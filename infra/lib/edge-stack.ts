// 入口: ブラウザ → CloudFront → 本人の MicroVM。EC2 を置かない。
//   - viewer request の CloudFront Functions が、署名付きのクッキーで利用者を決め、KVS から行き先と入口のトークンを引く
//   - /_gekko16/* は画面の Lambda（OAC 付きの関数 URL）: Cognito のログイン、起動待ち、秘密の格納
//   - MicroVM が 5xx を返したら、カスタムエラー応答で /_gekko16/unavailable を返し、起動待ちの画面へ送る
//   - 起動とトークンの更新は、SQS（FIFO、グループ = 利用者名）とワーカーの Lambda が行う。更新は Scheduler の 1 回だけの予約
// 署名の鍵は、デプロイの後に edge/setup-key.mjs で作る（SSM の SecureString は CloudFormation で作れないため）。
import * as path from 'node:path';
import {
  Aws, CfnOutput, Duration, RemovalPolicy, Stack, Tags,
  aws_cloudfront as cloudfront, aws_cloudfront_origins as origins, aws_cognito as cognito, aws_iam as iam,
  aws_lambda as lambda, aws_lambda_event_sources as sources, aws_logs as logs, aws_s3 as s3,
  aws_scheduler as scheduler, aws_sqs as sqs, aws_ssm as ssm,
} from 'aws-cdk-lib';
import type { StackProps } from 'aws-cdk-lib';
import type { Construct } from 'constructs';

export interface EdgeStackProps extends StackProps {
  readonly users: string[];
  readonly imageArn: string;
  readonly connectorArn: string;
  readonly executionRoleArns: string[];
  readonly secretsKeyArn: string;
  // 試験のときだけ縮める（E-11）。既定は 3600 秒と 45 分
  readonly idleSeconds?: number;
  readonly refreshMinutes?: number;
}

const ROOT = path.join(import.meta.dirname, '..', '..', 'edge');
const SCHEDULE_GROUP = 'gekko16-edge';
const CONFIG_PARAMETER = '/gekko16/edge/config';
const SESSION_KEY_PARAMETER = '/gekko16/edge/session-key';

export class EdgeStack extends Stack {
  constructor(scope: Construct, id: string, props: EdgeStackProps) {
    super(scope, id, props);
    Tags.of(this).add('Project', 'gekko16');
    const param = (name: string) => `arn:${Aws.PARTITION}:ssm:${Aws.REGION}:${Aws.ACCOUNT_ID}:parameter${name}`;

    // ---- 行き先とトークンの表、Edge の関数
    const kvs = new cloudfront.KeyValueStore(this, 'Routes', { keyValueStoreName: 'gekko16-routes' });
    const viewerRequest = new cloudfront.Function(this, 'ViewerRequest', {
      functionName: 'gekko16-viewer-request',
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromFile({ filePath: path.join(ROOT, 'viewer-request.js') }),
      keyValueStore: kvs,
    });

    // ---- 起動の待ち行列。同じ利用者の処理は 1 つずつ。何度も失敗したものは DLQ に残る
    const dlq = new sqs.Queue(this, 'StartDlq', {
      queueName: 'gekko16-start-dlq.fifo', fifo: true, retentionPeriod: Duration.days(4),
    });
    const queue = new sqs.Queue(this, 'StartQueue', {
      queueName: 'gekko16-start.fifo', fifo: true, contentBasedDeduplication: true,
      visibilityTimeout: Duration.minutes(16),
      deadLetterQueue: { queue: dlq, maxReceiveCount: 3 },
    });

    const code = lambda.Code.fromAsset(path.join(ROOT, 'app'));
    const common = {
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      code,
      memorySize: 256,
      environment: { CONFIG_PARAMETER, SESSION_KEY_PARAMETER },
    };

    // ---- 画面の Lambda
    const webLogs = new logs.LogGroup(this, 'WebLogs', {
      logGroupName: '/gekko16/edge/web', retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY,
    });
    const web = new lambda.Function(this, 'Web', {
      ...common, functionName: 'gekko16-edge-web', handler: 'web.handler', timeout: Duration.seconds(20), logGroup: webLogs,
    });
    web.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ssm:GetParameter'],
      resources: [param(CONFIG_PARAMETER), param(SESSION_KEY_PARAMETER), param('/gekko16/users/*/microvm')],
    }));
    // 秘密は、画面の Lambda の権限では書かない。ログインした本人の ID トークンを、ID プールで本人の資格情報に換えて書く
    queue.grantSendMessages(web);
    const webUrl = web.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.AWS_IAM });

    // ---- ワーカーと、MicroVM を操作するロール（利用者名を SourceIdentity にして引き受ける）
    const workerLogs = new logs.LogGroup(this, 'WorkerLogs', {
      logGroupName: '/gekko16/edge/worker', retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY,
    });
    const workerRole = new iam.Role(this, 'WorkerRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole')],
    });
    const operatorRole = new iam.Role(this, 'MicrovmOperatorRole', {
      roleName: 'gekko16-microvm-operator',
      assumedBy: new iam.ArnPrincipal(workerRole.roleArn),
      maxSessionDuration: Duration.hours(1),
    });
    operatorRole.assumeRolePolicy!.addStatements(new iam.PolicyStatement({
      actions: ['sts:SetSourceIdentity'], principals: [new iam.ArnPrincipal(workerRole.roleArn)],
    }));
    operatorRole.addToPolicy(new iam.PolicyStatement({
      actions: ['lambda:RunMicrovm', 'lambda:GetMicrovm', 'lambda:ResumeMicrovm', 'lambda:CreateMicrovmAuthToken'],
      resources: [props.imageArn, `${props.imageArn}:*`],
    }));
    operatorRole.addToPolicy(new iam.PolicyStatement({ actions: ['lambda:PassNetworkConnector'], resources: ['*'] }));
    operatorRole.addToPolicy(new iam.PolicyStatement({ actions: ['iam:PassRole'], resources: props.executionRoleArns }));
    workerRole.addToPolicy(new iam.PolicyStatement({
      actions: ['sts:AssumeRole', 'sts:SetSourceIdentity'], resources: [operatorRole.roleArn],
    }));
    workerRole.addToPolicy(new iam.PolicyStatement({
      actions: ['ssm:GetParameter'],
      resources: [param(CONFIG_PARAMETER), param('/gekko16/users/*/config'), param('/gekko16/users/*/microvm')],
    }));
    workerRole.addToPolicy(new iam.PolicyStatement({
      actions: ['ssm:PutParameter'], resources: [param('/gekko16/users/*/microvm')],
    }));
    workerRole.addToPolicy(new iam.PolicyStatement({
      actions: ['cloudfront-keyvaluestore:DescribeKeyValueStore', 'cloudfront-keyvaluestore:UpdateKeys'],
      resources: [kvs.keyValueStoreArn],
    }));

    const schedulerRole = new iam.Role(this, 'SchedulerRole', {
      assumedBy: new iam.ServicePrincipal('scheduler.amazonaws.com', {
        conditions: { StringEquals: { 'aws:SourceAccount': Aws.ACCOUNT_ID } },
      }),
    });
    queue.grantSendMessages(schedulerRole);
    const group = new scheduler.CfnScheduleGroup(this, 'ScheduleGroup', { name: SCHEDULE_GROUP });
    workerRole.addToPolicy(new iam.PolicyStatement({
      actions: ['scheduler:CreateSchedule', 'scheduler:UpdateSchedule'],
      resources: [`arn:${Aws.PARTITION}:scheduler:${Aws.REGION}:${Aws.ACCOUNT_ID}:schedule/${SCHEDULE_GROUP}/*`],
    }));
    workerRole.addToPolicy(new iam.PolicyStatement({ actions: ['iam:PassRole'], resources: [schedulerRole.roleArn] }));

    const worker = new lambda.Function(this, 'Worker', {
      ...common, functionName: 'gekko16-edge-worker', handler: 'worker.handler', timeout: Duration.minutes(15),
      role: workerRole, logGroup: workerLogs,
      environment: {
        ...common.environment,
        IDLE_SECONDS: String(props.idleSeconds ?? 3600),
        REFRESH_MINUTES: String(props.refreshMinutes ?? 45),
      },
    });
    worker.addEventSource(new sources.SqsEventSource(queue, { batchSize: 1, reportBatchItemFailures: true }));

    // ---- 配布。既定の行き先は仮のもの（関数が要求ごとに差し替える）
    const logBucket = new s3.Bucket(this, 'AccessLogs', {
      objectOwnership: s3.ObjectOwnership.OBJECT_WRITER,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      lifecycleRules: [{ expiration: Duration.days(30) }],
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    const dist = new cloudfront.Distribution(this, 'Distribution', {
      comment: 'gekko16 entrance',
      defaultBehavior: {
        origin: new origins.HttpOrigin('lambda-microvm.ap-northeast-1.on.aws', {
          protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
        }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        functionAssociations: [{ function: viewerRequest, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
      },
      additionalBehaviors: {
        '/_gekko16/*': {
          origin: origins.FunctionUrlOrigin.withOriginAccessControl(webUrl),
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        },
      },
      // MicroVM が予定外に終わると、KVS の行き先は次の更新（最長 45 分後）まで古いまま残り、中継が 5xx になる。
      // そのときは起動待ちの画面へ送り、ワーカーに新しい MicroVM を起動させる。
      // 状態コードは 503 のままにし（VS Code の fetch が HTML を正常な応答と取り違えないように）、
      // キャッシュしない（キャッシュのキーに利用者が入らないため、ほかの利用者に返さないように）。
      errorResponses: [502, 503, 504].map((httpStatus) => ({
        httpStatus, responseHttpStatus: 503, responsePagePath: '/_gekko16/unavailable', ttl: Duration.seconds(0),
      })),
      priceClass: cloudfront.PriceClass.PRICE_CLASS_200,
      enableLogging: true,
      logBucket,
      logFilePrefix: 'cloudfront/',
    });

    // ---- Cognito（自己登録なし。利用者のパスワードは、利用者が自分で設定する）
    const pool = new cognito.UserPool(this, 'Users', {
      userPoolName: 'gekko16-users',
      selfSignUpEnabled: false,
      signInAliases: { username: true },
      featurePlan: cognito.FeaturePlan.LITE,
      passwordPolicy: { minLength: 12 },
      accountRecovery: cognito.AccountRecovery.NONE,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const domain = pool.addDomain('Domain', {
      cognitoDomain: { domainPrefix: `gekko16-${this.node.addr.slice(0, 10)}` },
      managedLoginVersion: cognito.ManagedLoginVersion.CLASSIC_HOSTED_UI,
    });
    const client = pool.addClient('Browser', {
      userPoolClientName: 'gekko16-browser',
      generateSecret: false,
      authFlows: {},
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID],
        callbackUrls: [`https://${dist.distributionDomainName}/_gekko16/callback`],
        logoutUrls: [`https://${dist.distributionDomainName}/_gekko16/bye`],
      },
      idTokenValidity: Duration.hours(1),
      preventUserExistenceErrors: true,
    });
    // ---- ID プール: ID トークンを、本人の利用者名をタグに持つ一時的な資格情報に換える。
    //      このロールは、本人のパスにだけ、秘密の鍵で書ける（タグ username を IAM と KMS の条件で照らす）
    const providerName = `cognito-idp.${Aws.REGION}.amazonaws.com/${pool.userPoolId}`;
    const identityPool = new cognito.CfnIdentityPool(this, 'Identities', {
      identityPoolName: 'gekko16_identities',
      allowUnauthenticatedIdentities: false,
      allowClassicFlow: false,
      cognitoIdentityProviders: [{ clientId: client.userPoolClientId, providerName, serverSideTokenCheck: false }],
    });
    new cognito.CfnIdentityPoolPrincipalTag(this, 'IdentityTags', {
      identityPoolId: identityPool.ref,
      identityProviderName: providerName,
      principalTags: { username: 'cognito:username' },
      useDefaults: false,
    });
    const secretsWriter = new iam.Role(this, 'SecretsWriter', {
      roleName: 'gekko16-secrets-writer',
      description: 'gekko16: a signed-in user writes their own secrets (Cognito identity pool, authenticated)',
      maxSessionDuration: Duration.hours(1),
      assumedBy: new iam.FederatedPrincipal('cognito-identity.amazonaws.com', {
        StringEquals: { 'cognito-identity.amazonaws.com:aud': identityPool.ref },
        'ForAnyValue:StringLike': { 'cognito-identity.amazonaws.com:amr': 'authenticated' },
      }, 'sts:AssumeRoleWithWebIdentity').withSessionTags(),
    });
    const own = (name: string) => param(`/gekko16/users/\${aws:PrincipalTag/username}/${name}`);
    secretsWriter.addToPolicy(new iam.PolicyStatement({
      actions: ['ssm:PutParameter'], resources: [own('claude-oauth-token'), own('github-pat')],
    }));
    secretsWriter.addToPolicy(new iam.PolicyStatement({
      actions: ['kms:Encrypt'],
      resources: [props.secretsKeyArn],
      conditions: {
        StringEquals: { 'kms:ViaService': `ssm.${Aws.REGION}.amazonaws.com` },
        StringLike: { 'kms:EncryptionContext:PARAMETER_ARN': own('*') },
      },
    }));
    new cognito.CfnIdentityPoolRoleAttachment(this, 'IdentityRoles', {
      identityPoolId: identityPool.ref,
      roles: { authenticated: secretsWriter.roleArn },
    });

    for (const user of props.users) {
      new cognito.CfnUserPoolUser(this, `User-${user}`, {
        userPoolId: pool.userPoolId, username: user, messageAction: 'SUPPRESS',
      });
    }

    // ---- 2 つの Lambda が実行時に読む設定（秘密は入れない）。ここに置くのは、配布と Cognito の循環を切るため
    new ssm.StringParameter(this, 'Config', {
      parameterName: CONFIG_PARAMETER,
      description: 'gekko16 entrance config (no secrets)',
      stringValue: Stack.of(this).toJsonString({
        domain: dist.distributionDomainName,
        cognitoDomain: domain.baseUrl(),
        clientId: client.userPoolClientId,
        userPoolId: pool.userPoolId,
        users: props.users,
        kvsArn: kvs.keyValueStoreArn,
        queueUrl: queue.queueUrl,
        queueArn: queue.queueArn,
        operatorRoleArn: operatorRole.roleArn,
        schedulerRoleArn: schedulerRole.roleArn,
        scheduleGroup: group.name,
        identityPoolId: identityPool.ref,
        identityProvider: providerName,
        secretsKeyArn: props.secretsKeyArn,
      }),
    });

    new CfnOutput(this, 'Url', { value: `https://${dist.distributionDomainName}/` });
    new CfnOutput(this, 'KeyValueStoreArn', { value: kvs.keyValueStoreArn });
    new CfnOutput(this, 'UserPoolId', { value: pool.userPoolId });
  }
}
