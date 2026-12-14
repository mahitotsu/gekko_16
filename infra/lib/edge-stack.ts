// 入口: ブラウザ → CloudFront → 本人の MicroVM。EC2 を置かない。
//   - viewer request の CloudFront Functions が、署名付きのクッキーで利用者を決め、KVS から行き先と入口のトークンを引く
//   - /_gekko16/* は画面の Lambda（OAC 付きの関数 URL）: Cognito のログイン、起動待ち、GitHub との連携
//   - MicroVM が 5xx を返したら、カスタムエラー応答で /_gekko16/unavailable を返し、起動待ちの画面へ送る
//   - 起動とトークンの更新は、SQS（FIFO、グループ = 利用者名）とワーカーの Lambda が行う。更新は Scheduler の 1 回だけの予約
//   - GitHub との連携（実験 10）: AgentCore Identity のワークロード ID と、GitHub の資格情報プロバイダー。
//     作業環境は、トークンの仲介（IAM 認証の関数 URL）からトークンを受け取る。-c githubClientId=<GitHub App の Client ID> のときだけ作る
// 署名の鍵は、デプロイの後に edge/setup-key.mjs で作る（SSM の SecureString は CloudFormation で作れないため）。
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  Aws, CfnOutput, CustomResource, Duration, RemovalPolicy, Stack, Tags, custom_resources as cr,
  aws_cloudfront as cloudfront, aws_cloudfront_origins as origins, aws_cognito as cognito, aws_iam as iam,
  aws_lambda as lambda, aws_lambda_event_sources as sources, aws_logs as logs, aws_s3 as s3, aws_s3_deployment as s3deploy,
  aws_scheduler as scheduler, aws_secretsmanager as secretsmanager, aws_sqs as sqs, aws_ssm as ssm,
  aws_bedrockagentcore as agentcore, aws_dynamodb as dynamodb,
} from 'aws-cdk-lib';
import type { StackProps } from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import { BROKER_URL_PARAMETER, MCP_RELAY_URL_PARAMETER, WORKSPACE_CONFIG_PARAMETER } from './workspace-stack.ts';

export interface EdgeStackProps extends StackProps {
  readonly imageArn: string;
  readonly connectorArn: string;
  // 全員で共有する実行ロール
  readonly executionRoleArn: string;
  readonly secretsKeyArn: string;
  readonly fileSystemArn: string;
  readonly fileSystemId: string;
  // 試験のときだけ縮める（E-11）。既定は 3600 秒と 45 分
  readonly idleSeconds?: number;
  readonly refreshMinutes?: number;
  // GitHub App の Client ID（秘密ではない）。ないときは、GitHub との連携の資源を作らない
  readonly githubClientId?: string;
}

const ROOT = path.join(import.meta.dirname, '..', '..', 'edge');
const SCHEDULE_GROUP = 'gekko16-edge';
const CONFIG_PARAMETER = '/gekko16/edge/config';
const SESSION_KEY_PARAMETER = '/gekko16/edge/session-key';
const GITHUB_WORKLOAD = 'gekko16-workspace';
const GITHUB_PROVIDER = 'gekko16-github';
const GITHUB_SECRET = 'gekko16/github-app';
const GITHUB_RETURN_PATH = '/_gekko16/github/callback';
// 作業環境を持てる人の Cognito のグループ。グループの外の人は、案内と紹介ページだけを見られる
const WORKSPACE_GROUP = 'workspace';

// ログインの画面（Cognito の classic hosted UI）の見た目。使えるクラスと属性は Cognito が決めている。CSS は 3 KB まで
const LOGIN_CSS = [
  '.background-customizable{background-color:#FBF7EE}',
  '.banner-customizable{padding:16px 0 8px 0;background-color:#EEF5E6}',
  '.logo-customizable{max-width:80%;max-height:100%}',
  '.label-customizable{font-weight:400;color:#2F3A2E}',
  '.textDescription-customizable{padding-top:10px;padding-bottom:10px;display:block;font-size:15px;color:#2F3A2E}',
  '.inputField-customizable{width:100%;height:42px;color:#2F3A2E;background-color:#FFFDF8;border:1px solid #D9D2C2}',
  '.inputField-customizable:focus{border-color:#3F6E3A;outline:0}',
  '.submitButton-customizable{font-size:15px;font-weight:bold;margin:16px 0 0 0;width:100%;height:44px;color:#FFFFFF;background-color:#3F6E3A}',
  '.submitButton-customizable:hover{color:#FFFFFF;background-color:#2C5228}',
  '.errorMessage-customizable{margin:8px 0 8px 0;padding:8px;font-size:14px;width:100%;background:#FBE9E5;border:1px solid #E7B8AE;color:#7A2E22;box-sizing:border-box}',
].join('');

// ロゴと CSS を SetUICustomization で設定する。CloudFormation の型は CSS しか持たず、ロゴ（バイナリ）は API でしか渡せない。
// ロゴと CSS は 1 回の呼び出しで一緒に設定する決まり（片方だけ送ると、もう片方は消える）
const BRANDING_HANDLER = `
const { CognitoIdentityProviderClient, SetUICustomizationCommand } = require('@aws-sdk/client-cognito-identity-provider');
const client = new CognitoIdentityProviderClient({});
exports.handler = async (event) => {
  const p = event.ResourceProperties;
  if (event.RequestType !== 'Delete') {
    await client.send(new SetUICustomizationCommand({ UserPoolId: p.UserPoolId, CSS: p.Css, ImageFile: Buffer.from(p.Logo, 'base64') }));
  }
  return { PhysicalResourceId: 'gekko16-login-branding-' + p.UserPoolId };
};`;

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

    // ---- 利用者と MicroVM の記録（実験 13）
    //   users    … 利用者名 → グループの一員か、初期化の状態、アクセスポイント、MicroVM の状態。画面の Lambda とワーカーが書く
    //   microvms … MicroVM の ID の先頭 40 文字 → 利用者、アクセスポイント。書くのはワーカーだけで、仲介は読むだけ。
    //              仲介は、実行ロールのセッション名（Lambda-microvmsExecutor-<ID の先頭 40 文字>）でこの表を引き、利用者を決める
    const usersTable = new dynamodb.TableV2(this, 'UsersTable', {
      tableName: 'gekko16-users',
      partitionKey: { name: 'user', type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const microvmsTable = new dynamodb.TableV2(this, 'MicrovmsTable', {
      tableName: 'gekko16-microvms',
      partitionKey: { name: 'key', type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      timeToLiveAttribute: 'expiresAt',
      removalPolicy: RemovalPolicy.DESTROY,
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
      resources: [param(CONFIG_PARAMETER), param(SESSION_KEY_PARAMETER)],
    }));
    usersTable.grantReadWriteData(web);
    queue.grantSendMessages(web);
    // セッションの行（s:<ハッシュ>、u:<利用者>:session）を、ログインで書き、ログアウトで消し、要求ごとに読む
    web.addToRolePolicy(new iam.PolicyStatement({
      actions: ['cloudfront-keyvaluestore:DescribeKeyValueStore', 'cloudfront-keyvaluestore:GetKey', 'cloudfront-keyvaluestore:UpdateKeys'],
      resources: [kvs.keyValueStoreArn],
    }));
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
    operatorRole.addToPolicy(new iam.PolicyStatement({ actions: ['iam:PassRole'], resources: [props.executionRoleArn] }));
    workerRole.addToPolicy(new iam.PolicyStatement({
      actions: ['sts:AssumeRole', 'sts:SetSourceIdentity'], resources: [operatorRole.roleArn],
    }));
    workerRole.addToPolicy(new iam.PolicyStatement({
      actions: ['ssm:GetParameter'], resources: [param(CONFIG_PARAMETER), param(WORKSPACE_CONFIG_PARAMETER)],
    }));
    usersTable.grantReadWriteData(workerRole);
    microvmsTable.grantWriteData(workerRole);
    // 初期化: 利用者のアクセスポイントを作る（パスは /users/<利用者>。ワーカーのコードが決める）
    const accessPointArns = `arn:${Aws.PARTITION}:elasticfilesystem:${Aws.REGION}:${Aws.ACCOUNT_ID}:access-point/*`;
    workerRole.addToPolicy(new iam.PolicyStatement({
      actions: ['elasticfilesystem:CreateAccessPoint', 'elasticfilesystem:DescribeAccessPoints'],
      resources: [props.fileSystemArn, accessPointArns],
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
    // ---- 紹介ページなど、静的なページ（edge/site/public）。S3 は CloudFront からだけ読める。
    //      ログインの確かめは、/about/* に付ける CloudFront の関数が行う
    const siteBucket = new s3.Bucket(this, 'Site', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    // 紹介ページは公開。/ で終わる URL に index.html を足すだけの関数（KVS は読まない）
    const siteIndex = new cloudfront.Function(this, 'SiteIndex', {
      functionName: 'gekko16-site-index',
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromFile({ filePath: path.join(ROOT, 'site-index.js') }),
    });
    // 画面の Lambda のページと同じ方針の CSP。同じサイトの画像と動画（デモの録画など）だけを許す
    const siteHeaders = new cloudfront.ResponseHeadersPolicy(this, 'SiteHeaders', {
      responseHeadersPolicyName: 'gekko16-site',
      securityHeadersBehavior: {
        contentSecurityPolicy: {
          contentSecurityPolicy: "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; media-src 'self'; connect-src 'self'; form-action 'self'",
          override: true,
        },
        contentTypeOptions: { override: true },
        referrerPolicy: { referrerPolicy: cloudfront.HeadersReferrerPolicy.SAME_ORIGIN, override: true },
      },
    });

    // 振り分け: /code/* は VS Code（本人の MicroVM）、/about/* は S3 の静的なページ（公開。ログインは要らない）。
    // それ以外（案内 /、/_gekko16/*）は画面の Lambda
    const webOrigin = origins.FunctionUrlOrigin.withOriginAccessControl(webUrl);
    const toWeb = {
      origin: webOrigin,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
    };
    const dist = new cloudfront.Distribution(this, 'Distribution', {
      comment: 'gekko16 entrance',
      defaultBehavior: toWeb,
      additionalBehaviors: {
        '/code/*': {
          origin: new origins.HttpOrigin('lambda-microvm.ap-northeast-1.on.aws', {
            protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
          }),
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          functionAssociations: [{ function: viewerRequest, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
        },
        '/_gekko16/*': { ...toWeb, viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY },
        '/about/*': {
          origin: origins.S3BucketOrigin.withOriginAccessControl(siteBucket),
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
          responseHeadersPolicy: siteHeaders,
          functionAssociations: [{ function: siteIndex, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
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

    new s3deploy.BucketDeployment(this, 'SiteFiles', {
      sources: [s3deploy.Source.asset(path.join(ROOT, 'site', 'public'))],
      destinationBucket: siteBucket,
      distribution: dist,
      distributionPaths: ['/about/*'],
    });

    // ---- Cognito（自己登録なし）。管理者が edge/admin-user.mjs で利用者名とメールを登録すると、Cognito が仮のパスワードを
    //      招待メールで送る（管理者は値を見ない）。利用者は初回のログインで、自分のパスワードに変える。忘れたら、メールで再設定する
    const pool = new cognito.UserPool(this, 'Users', {
      userPoolName: 'gekko16-users',
      selfSignUpEnabled: false,
      signInAliases: { username: true },
      featurePlan: cognito.FeaturePlan.LITE,
      passwordPolicy: { minLength: 12, tempPasswordValidity: Duration.days(7) },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      userInvitation: {
        emailSubject: 'gekko_16 の作業環境に招待されました',
        emailBody: [
          'gekko_16 の作業環境に招待されました。',
          '',
          `入口: https://${dist.distributionDomainName}/`,
          '利用者名: {username}',
          '仮のパスワード: {####}',
          '',
          '「ログインする」から入り、仮のパスワードでログインしてください。',
          '最初のログインで、自分のパスワード（12 文字以上、英大文字・英小文字・数字・記号を含む）に変えます。',
          '仮のパスワードは 7 日で使えなくなります。そのときは管理者に連絡してください。',
        ].join('<br>'),
      },
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const domain = pool.addDomain('Domain', {
      cognitoDomain: { domainPrefix: `gekko16-${this.node.addr.slice(0, 10)}` },
      managedLoginVersion: cognito.ManagedLoginVersion.CLASSIC_HOSTED_UI,
    });
    // 認可コードをトークンに換えるのは画面の Lambda（BFF）なので、秘密を持つコンフィデンシャルクライアントにする。
    // PKCE も続けて使う。ブラウザに渡るのは認可コードだけで、トークンは画面の Lambda の外に出ない
    const client = pool.addClient('Browser', {
      userPoolClientName: 'gekko16-browser',
      generateSecret: true,
      authFlows: {},
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID],
        callbackUrls: [`https://${dist.distributionDomainName}/_gekko16/callback`],
        // /_gekko16/login は、ログインに失敗したときに、Cognito のセッションを消してからログインし直すため（/_gekko16/relogin）
        logoutUrls: [`https://${dist.distributionDomainName}/_gekko16/bye`, `https://${dist.distributionDomainName}/_gekko16/login`],
      },
      idTokenValidity: Duration.hours(1),
      preventUserExistenceErrors: true,
    });
    // クライアントの秘密は Secrets Manager に置き、画面の Lambda だけが読む。値は CDK のカスタムリソースが
    // Cognito から読む（フィーチャーフラグ logUserPoolClientSecretValue が無効なので、そのログには出ない）
    const clientSecret = new secretsmanager.Secret(this, 'CognitoClientSecret', {
      secretName: 'gekko16/cognito-client',
      description: 'gekko16: Cognito app client secret. Only the web Lambda (BFF) reads it',
      secretStringValue: client.userPoolClientSecret,
    });
    // 権限は名前で書く（秘密の ARN を参照すると、秘密 → クライアント → CloudFront → 画面の Lambda と循環するため）
    web.addToRolePolicy(new iam.PolicyStatement({
      actions: ['secretsmanager:GetSecretValue'],
      resources: [`arn:${Aws.PARTITION}:secretsmanager:${Aws.REGION}:${Aws.ACCOUNT_ID}:secret:gekko16/cognito-client-??????`],
    }));
    // ---- ID プール: ID トークンを、本人の利用者名をタグに持つ一時的な資格情報に換える。
    //      このロールは、本人のパスにだけ、秘密の鍵で書ける（タグ username を IAM と KMS の条件で照らす）。
    //      実験 10 で PAT の登録をやめたので、画面からは使っていない。確かめ終わったら消す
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
      actions: ['ssm:PutParameter'], resources: [own('github-pat')],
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

    // ---- ログインの画面に、ヤモリのロゴと配色を載せる（ロゴは edge/branding/logo.png）
    const brandingFn = new lambda.Function(this, 'LoginBranding', {
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      handler: 'index.handler',
      code: lambda.Code.fromInline(BRANDING_HANDLER),
      timeout: Duration.seconds(30),
      logGroup: new logs.LogGroup(this, 'LoginBrandingLogs', {
        retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    brandingFn.addToRolePolicy(new iam.PolicyStatement({ actions: ['cognito-idp:SetUICustomization'], resources: [pool.userPoolArn] }));
    const branding = new CustomResource(this, 'LoginBrandingApplied', {
      serviceToken: new cr.Provider(this, 'LoginBrandingProvider', { onEventHandler: brandingFn }).serviceToken,
      properties: {
        UserPoolId: pool.userPoolId,
        Css: LOGIN_CSS,
        Logo: fs.readFileSync(path.join(ROOT, 'branding', 'logo.png')).toString('base64'),
      },
    });
    branding.node.addDependency(domain);

    // ---- GitHub との連携（実験 10）
    let github: { workloadName: string; providerName: string } | undefined;
    if (props.githubClientId) {
      github = { workloadName: GITHUB_WORKLOAD, providerName: GITHUB_PROVIDER };
      // GitHub App のクライアントシークレット。デプロイの後に、管理者が {"clientSecret":"..."} を自分で入れる（ここでは仮の値）
      const appSecret = new secretsmanager.Secret(this, 'GithubAppSecret', {
        secretName: GITHUB_SECRET,
        description: 'gekko16: GitHub App client secret. Put {"clientSecret":"<value>"} yourself after the deploy',
        generateSecretString: { secretStringTemplate: '{}', generateStringKey: 'clientSecret', excludePunctuation: true },
        removalPolicy: RemovalPolicy.DESTROY,
      });
      const secretPolicy = appSecret.addToResourcePolicy(new iam.PolicyStatement({
        principals: [new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com')],
        actions: ['secretsmanager:GetSecretValue'],
        resources: ['*'],
        conditions: { StringEquals: { 'aws:SourceAccount': Aws.ACCOUNT_ID } },
      }));
      const workload = new agentcore.CfnWorkloadIdentity(this, 'GithubWorkload', {
        name: GITHUB_WORKLOAD,
        allowedResourceOauth2ReturnUrls: [`https://${dist.distributionDomainName}${GITHUB_RETURN_PATH}`],
      });
      const provider = new agentcore.CfnOAuth2CredentialProvider(this, 'GithubProvider', {
        name: GITHUB_PROVIDER,
        credentialProviderVendor: 'GithubOauth2',
        oauth2ProviderConfigInput: {
          githubOauth2ProviderConfig: {
            clientId: props.githubClientId,
            clientSecretSource: 'EXTERNAL',
            clientSecretConfig: { secretId: appSecret.secretArn, jsonKey: 'clientSecret' },
          },
        },
      });
      if (secretPolicy.policyDependable) provider.node.addDependency(secretPolicy.policyDependable);

      // AgentCore Identity を呼べるのは、画面の Lambda と仲介の Lambda だけ（利用者を決めるのは、この 2 つ）
      const ac = (resource: string) => `arn:${Aws.PARTITION}:bedrock-agentcore:${Aws.REGION}:${Aws.ACCOUNT_ID}:${resource}`;
      const identityStatements = [
        new iam.PolicyStatement({
          actions: ['bedrock-agentcore:GetWorkloadAccessTokenForUserId', 'bedrock-agentcore:GetResourceOauth2Token',
            'bedrock-agentcore:CompleteResourceTokenAuth'],
          resources: [
            ac('workload-identity-directory/default'),
            ac(`workload-identity-directory/default/workload-identity/${GITHUB_WORKLOAD}`),
            ac('token-vault/default'),
            ac(`token-vault/default/oauth2credentialprovider/${GITHUB_PROVIDER}`),
            provider.attrCredentialProviderArn,
          ],
        }),
        // GetResourceOauth2Token は、呼び出し元の権限でプロバイダーのシークレットを読む
        new iam.PolicyStatement({ actions: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'], resources: [appSecret.secretArn] }),
      ];
      for (const st of identityStatements) web.addToRolePolicy(st);

      // ---- トークンの仲介。作業環境の実行ロールの SigV4 だけを受ける（IAM 認証の関数 URL）
      const brokerLogs = new logs.LogGroup(this, 'BrokerLogs', {
        logGroupName: '/gekko16/edge/broker', retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY,
      });
      const broker = new lambda.Function(this, 'Broker', {
        ...common, functionName: 'gekko16-github-broker', handler: 'broker.handler', timeout: Duration.seconds(10),
        logGroup: brokerLogs, environment: { ...common.environment, ACCOUNT_ID: Aws.ACCOUNT_ID },
      });
      broker.addToRolePolicy(new iam.PolicyStatement({
        actions: ['ssm:GetParameter'], resources: [param(CONFIG_PARAMETER)],
      }));
      microvmsTable.grantReadData(broker);
      // ---- EFS のマウント用のロール（実験 12）。仲介だけが、タグ ap（本人のアクセスポイントの ID）と
      //      SourceIdentity（利用者名）を付けて引き受ける。権限は、タグと同じアクセスポイント経由のマウントと書き込みだけ
      const mountRole = new iam.Role(this, 'EfsMountRole', {
        roleName: 'gekko16-efs-mount',
        assumedBy: new iam.ArnPrincipal(broker.role!.roleArn),
        description: 'gekko16: mounts only the access point named by the session tag ap',
        maxSessionDuration: Duration.hours(1),
      });
      mountRole.assumeRolePolicy!.addStatements(new iam.PolicyStatement({
        principals: [new iam.ArnPrincipal(broker.role!.roleArn)],
        actions: ['sts:TagSession'],
        conditions: { 'ForAllValues:StringEquals': { 'aws:TagKeys': ['ap'] }, StringLike: { 'aws:RequestTag/ap': 'fsap-*' } },
      }), new iam.PolicyStatement({
        principals: [new iam.ArnPrincipal(broker.role!.roleArn)],
        actions: ['sts:SetSourceIdentity'],
      }));
      mountRole.addToPolicy(new iam.PolicyStatement({
        actions: ['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite'],
        resources: [props.fileSystemArn],
        conditions: {
          StringEquals: {
            'elasticfilesystem:AccessPointArn':
              `arn:${Aws.PARTITION}:elasticfilesystem:${Aws.REGION}:${Aws.ACCOUNT_ID}:access-point/\${aws:PrincipalTag/ap}`,
          },
        },
      }));
      broker.addToRolePolicy(new iam.PolicyStatement({
        actions: ['sts:AssumeRole', 'sts:TagSession', 'sts:SetSourceIdentity'], resources: [mountRole.roleArn],
      }));
      broker.addEnvironment('EFS_MOUNT_ROLE_ARN', mountRole.roleArn);
      for (const st of identityStatements) broker.addToRolePolicy(st);
      const brokerUrl = broker.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.AWS_IAM });
      // 実行ロールは、仲介を呼べるだけ。AgentCore Identity の権限は持たない。
      // 関数 URL の呼び出しには、InvokeFunctionUrl と InvokeFunction の両方が要る
      const execRole = iam.Role.fromRoleArn(this, 'ExecRole', props.executionRoleArn, { mutable: true });
      execRole.addToPrincipalPolicy(new iam.PolicyStatement({
        actions: ['lambda:InvokeFunctionUrl', 'lambda:InvokeFunction'],
        resources: [broker.functionArn],
      }));
      // ---- GitHub MCP の中継（実験 11）。仲介と同じく、実行ロールの SigV4 だけを受け、セッション名で利用者を決める。
      //      本人のトークンを付けて GitHub MCP に送り、許可リストのツールだけを通す
      const relayLogs = new logs.LogGroup(this, 'McpRelayLogs', {
        logGroupName: '/gekko16/edge/mcp-relay', retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY,
      });
      const relay = new lambda.Function(this, 'McpRelay', {
        ...common, functionName: 'gekko16-mcp-relay', handler: 'mcp-relay.handler', timeout: Duration.seconds(30),
        logGroup: relayLogs, environment: { ...common.environment, ACCOUNT_ID: Aws.ACCOUNT_ID },
      });
      relay.addToRolePolicy(new iam.PolicyStatement({ actions: ['ssm:GetParameter'], resources: [param(CONFIG_PARAMETER)] }));
      microvmsTable.grantReadData(relay);
      for (const st of identityStatements) relay.addToRolePolicy(st);
      const relayUrl = relay.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.AWS_IAM });
      new ssm.StringParameter(this, 'McpRelayUrl', {
        parameterName: MCP_RELAY_URL_PARAMETER,
        description: 'gekko16: the URL of the GitHub MCP relay',
        stringValue: relayUrl.url,
      });
      execRole.addToPrincipalPolicy(new iam.PolicyStatement({
        actions: ['lambda:InvokeFunctionUrl', 'lambda:InvokeFunction'],
        resources: [relay.functionArn],
      }));
      // AgentCore Gateway を前に置く試験（A）。Gateway は試験の間だけ CDK の外で作るので、アカウントの Gateway に許す
      execRole.addToPrincipalPolicy(new iam.PolicyStatement({
        actions: ['bedrock-agentcore:InvokeGateway'],
        resources: [ac('gateway/*')],
      }));

      new ssm.StringParameter(this, 'BrokerUrl', {
        parameterName: BROKER_URL_PARAMETER,
        description: 'gekko16: the URL where the workspace gets its GitHub token and EFS credentials',
        stringValue: brokerUrl.url,
      });
      new CfnOutput(this, 'GithubCallbackUrl', {
        value: provider.attrCallbackUrl,
        description: 'Register this as the Callback URL of the GitHub App',
      });
      new CfnOutput(this, 'GithubAppSecretName', { value: GITHUB_SECRET });
      new CfnOutput(this, 'GithubWorkloadArn', { value: workload.attrWorkloadIdentityArn });
    }

    new cognito.CfnUserPoolGroup(this, 'WorkspaceGroup', {
      userPoolId: pool.userPoolId, groupName: WORKSPACE_GROUP,
      description: 'gekko16: users who have a workspace. Others can only read the guide and the about page',
    });

    // ---- 2 つの Lambda が実行時に読む設定（秘密は入れない）。ここに置くのは、配布と Cognito の循環を切るため
    new ssm.StringParameter(this, 'Config', {
      parameterName: CONFIG_PARAMETER,
      description: 'gekko16 entrance config (no secrets)',
      stringValue: Stack.of(this).toJsonString({
        domain: dist.distributionDomainName,
        cognitoDomain: domain.baseUrl(),
        clientId: client.userPoolClientId,
        clientSecretArn: clientSecret.secretArn,
        userPoolId: pool.userPoolId,
        workspaceGroup: WORKSPACE_GROUP,
        usersTable: usersTable.tableName,
        microvmsTable: microvmsTable.tableName,
        workspaceConfigParameter: WORKSPACE_CONFIG_PARAMETER,
        fileSystemId: props.fileSystemId,
        kvsArn: kvs.keyValueStoreArn,
        queueUrl: queue.queueUrl,
        queueArn: queue.queueArn,
        operatorRoleArn: operatorRole.roleArn,
        schedulerRoleArn: schedulerRole.roleArn,
        scheduleGroup: group.name,
        identityPoolId: identityPool.ref,
        identityProvider: providerName,
        secretsKeyArn: props.secretsKeyArn,
        ...(github ? { github } : {}),
      }),
    });

    new CfnOutput(this, 'Url', { value: `https://${dist.distributionDomainName}/` });
    new CfnOutput(this, 'KeyValueStoreArn', { value: kvs.keyValueStoreArn });
    new CfnOutput(this, 'UserPoolId', { value: pool.userPoolId });
  }
}
