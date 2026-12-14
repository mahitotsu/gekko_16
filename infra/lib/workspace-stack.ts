// 作業環境の静的な基盤。MicroVM そのものは、入口のワーカー（edge/、edge-stack.ts）が利用者ごとに起動する。
import * as path from 'node:path';
import {
  Aws, CfnOutput, Duration, RemovalPolicy, Stack, Tags,
  aws_cloudtrail as cloudtrail,
  aws_ec2 as ec2,
  aws_ecr as ecr,
  aws_efs as efs,
  aws_iam as iam,
  aws_kms as kms,
  aws_lambda as lambda,
  aws_logs as logs,
  aws_route53resolver as r53r,
  aws_s3 as s3,
  aws_s3_assets as assets,
  aws_ssm as ssm,
} from 'aws-cdk-lib';
import type { StackProps } from 'aws-cdk-lib';
import type { Construct } from 'constructs';

export type WorkspaceStackProps = StackProps;

// 作業環境の共通の設定（秘密は入れない）。ワーカーが MicroVM の起動に使う
export const WORKSPACE_CONFIG_PARAMETER = '/gekko16/workspace/config';
// トークンの仲介の URL。入口のスタックが書き、作業環境のスクリプトが読む
export const BROKER_URL_PARAMETER = '/gekko16/edge/broker-url';

const BASE_IMAGE_ARN = 'arn:aws:lambda:ap-northeast-1:aws:microvm-image:al2023-1';
const BASE_IMAGE_VERSION = '4';
const VPC_CIDR = '10.16.0.0/16';
const AZ = 'ap-northeast-1a';
// エージェントと作業環境が名前を引ける宛先。ほかは NXDOMAIN を返す。Microsoft のドメインは入れない
// Bedrock（bedrock-runtime.ap-northeast-1.amazonaws.com）は *.amazonaws.com に含まれる。
// *.lambda-url... は、GitHub のトークンの仲介（Gekko16Edge の関数 URL）のため。ホスト名は Edge のデプロイで決まるので、
// ワイルドカードで許す。Box の中の AI は Box の許可リストに縛られるので、AI から届く先は増えない（実験 10）
// api.githubcopilot.com と、その CNAME の行き先（glb-…github.com）は、リモートの GitHub MCP の試験のため。
// DNS Firewall は CNAME の行き先も判定する（実験 11 の手順 1。経路が決まったら見直す）
const ALLOWED_DOMAINS = ['github.com', 'api.github.com', '*.amazonaws.com', '*.lambda-url.ap-northeast-1.on.aws', 'api.githubcopilot.com', 'glb-db52c2cf8be544.github.com'];
// 推論のモデル。日本国内（東京と大阪）だけで推論する推論プロファイル。費用を抑えるため Haiku だけを許す
const BEDROCK_PROFILE = 'jp.anthropic.claude-haiku-4-5-20251001-v1:0';
const BEDROCK_MODEL = 'anthropic.claude-haiku-4-5-20251001-v1:0';
const BEDROCK_MODEL_REGIONS = ['ap-northeast-1', 'ap-northeast-3'];

export class WorkspaceStack extends Stack {
  // 入口のスタック（edge-stack.ts）が MicroVM を起動するために使う
  public readonly imageArn: string;
  public readonly connectorArn: string;
  // 全員で共有する実行ロール（実験 13）。利用者は、AWS が付けるセッション名の MicroVM の ID で見分ける
  public readonly executionRoleArn: string;
  // 利用者の秘密（claude.ai のトークン、GitHub の PAT）を暗号化する鍵。入口の ID プールのロールが、これで書く
  public readonly secretsKeyArn: string;
  // 作業領域の EFS。入口のスタックの、マウント用のロール（実験 12）が使う
  public readonly fileSystemArn: string;
  public readonly fileSystemId: string;

  constructor(scope: Construct, id: string, props: WorkspaceStackProps) {
    super(scope, id, props);
    Tags.of(this).add('Project', 'gekko16');

    // ---- ネットワーク: 1 AZ、公開サブネット、NAT なし。出口はコネクタの公開 IPv4 だけ
    const vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr(VPC_CIDR),
      availabilityZones: [AZ],
      natGateways: 0,
      subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 }],
      restrictDefaultSecurityGroup: false,
    });
    const subnetIds = vpc.publicSubnets.map((s) => s.subnetId);

    const efsSg = new ec2.SecurityGroup(this, 'EfsSg', {
      vpc, description: 'gekko16 EFS: NFS from the connector only', allowAllOutbound: false,
    });
    const connectorSg = new ec2.SecurityGroup(this, 'ConnectorSg', {
      vpc, description: 'gekko16 MicroVM egress: HTTPS, NFS to EFS, VPC DNS', allowAllOutbound: false,
    });
    connectorSg.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'HTTPS');
    connectorSg.addEgressRule(efsSg, ec2.Port.tcp(2049), 'NFS to EFS');
    connectorSg.addEgressRule(ec2.Peer.ipv4(VPC_CIDR), ec2.Port.udp(53), 'VPC DNS');
    connectorSg.addEgressRule(ec2.Peer.ipv4(VPC_CIDR), ec2.Port.tcp(53), 'VPC DNS');
    efsSg.addIngressRule(connectorSg, ec2.Port.tcp(2049), 'NFS from the connector');

    // ---- ログ
    const microvmLogs = new logs.LogGroup(this, 'MicrovmLogs', {
      logGroupName: '/gekko16/microvm', retention: logs.RetentionDays.ONE_WEEK, removalPolicy: RemovalPolicy.DESTROY,
    });
    // Box の判定記録。利用者ごとのストリームに、本人の実行ロールだけが書く
    const boxLogs = new logs.LogGroup(this, 'BoxLogs', {
      logGroupName: '/gekko16/box', retention: logs.RetentionDays.ONE_WEEK, removalPolicy: RemovalPolicy.DESTROY,
    });
    const dnsLogs = new logs.LogGroup(this, 'DnsLogs', {
      logGroupName: '/gekko16/dns', retention: logs.RetentionDays.ONE_WEEK, removalPolicy: RemovalPolicy.DESTROY,
    });

    // ---- DNS Firewall: 許可リストのほかは NXDOMAIN。問い合わせはログに残す
    const allowList = new r53r.CfnFirewallDomainList(this, 'DnsAllow', { name: 'gekko16-allow', domains: ALLOWED_DOMAINS });
    const blockAll = new r53r.CfnFirewallDomainList(this, 'DnsBlockAll', { name: 'gekko16-block-all', domains: ['*'] });
    const ruleGroup = new r53r.CfnFirewallRuleGroup(this, 'DnsRules', {
      name: 'gekko16',
      firewallRules: [
        { firewallDomainListId: allowList.attrId, priority: 100, action: 'ALLOW' },
        { firewallDomainListId: blockAll.attrId, priority: 200, action: 'BLOCK', blockResponse: 'NXDOMAIN' },
      ],
    });
    new r53r.CfnFirewallRuleGroupAssociation(this, 'DnsRulesAssoc', {
      name: 'gekko16', firewallRuleGroupId: ruleGroup.attrId, vpcId: vpc.vpcId, priority: 101,
    });
    const queryLog = new r53r.CfnResolverQueryLoggingConfig(this, 'DnsQueryLog', {
      name: 'gekko16', destinationArn: dnsLogs.logGroupArn,
    });
    new r53r.CfnResolverQueryLoggingConfigAssociation(this, 'DnsQueryLogAssoc', {
      resolverQueryLogConfigId: queryLog.attrId, resourceId: vpc.vpcId,
    });

    // ---- 実行ロール（全員で共有）。EFS と Parameter Store の利用者ごとの権限は持たない
    const lambdaTrust = () => new iam.ServicePrincipal('lambda.amazonaws.com', {
      conditions: { StringEquals: { 'aws:SourceAccount': Aws.ACCOUNT_ID } },
    });
    const logsStatement = new iam.PolicyStatement({
      actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
      resources: [microvmLogs.logGroupArn, `${microvmLogs.logGroupArn}:*`],
    });

    // ---- コンテナのイメージは、ECR のプルスルーキャッシュ（上流は ECR Public）から取る（実験 9）。
    //      ECR は *.amazonaws.com にあるので、DNS Firewall に宛先を足さずに済む
    const ecrPublicPrefix = 'ecr-public';
    new ecr.CfnPullThroughCacheRule(this, 'EcrPublicCache', {
      ecrRepositoryPrefix: ecrPublicPrefix, upstreamRegistry: 'ecr-public', upstreamRegistryUrl: 'public.ecr.aws',
    });
    const ecrPullStatements = [
      new iam.PolicyStatement({ actions: ['ecr:GetAuthorizationToken'], resources: ['*'] }),
      new iam.PolicyStatement({
        actions: [
          'ecr:BatchGetImage', 'ecr:GetDownloadUrlForLayer', 'ecr:BatchCheckLayerAvailability',
          // プルスルーキャッシュの初回の取得で、リポジトリを作って上流から取り込む
          'ecr:BatchImportUpstreamImage', 'ecr:CreateRepository',
        ],
        resources: [`arn:${Aws.PARTITION}:ecr:${Aws.REGION}:${Aws.ACCOUNT_ID}:repository/${ecrPublicPrefix}/*`],
      }),
    ];

    // 推論（Claude Code が Bedrock を呼ぶ）。Box の外のゲートウェイが実行ロールで署名する。
    // 推論プロファイルは Haiku だけ。基盤モデルは、このプロファイルを通した呼び出しにだけ許す
    const profileArn = `arn:${Aws.PARTITION}:bedrock:${Aws.REGION}:${Aws.ACCOUNT_ID}:inference-profile/${BEDROCK_PROFILE}`;
    const bedrockStatements = [
      new iam.PolicyStatement({
        actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
        resources: [profileArn],
      }),
      new iam.PolicyStatement({
        actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
        resources: BEDROCK_MODEL_REGIONS.map((r) => `arn:${Aws.PARTITION}:bedrock:${r}::foundation-model/${BEDROCK_MODEL}`),
        conditions: { StringEquals: { 'bedrock:InferenceProfileArn': profileArn } },
      }),
    ];
    // 共有の実行ロール。利用者ごとの区別は、IAM ではなく、仲介が MicroVM の記録で行う（docs/auth.md 5 節）
    const execRole = new iam.Role(this, 'ExecRole', {
      roleName: 'gekko16-exec',
      assumedBy: lambdaTrust(),
      description: 'gekko16 MicroVM execution role shared by all users',
    });
    execRole.addToPolicy(logsStatement);
    ecrPullStatements.forEach((s) => execRole.addToPolicy(s));
    bedrockStatements.forEach((s) => execRole.addToPolicy(s));
    // Box の判定記録。ストリームは <利用者>/<sub> で、作業環境のランチャーが作る。IAM では本人のストリームに絞れない（共有ロールの弱点）
    execRole.addToPolicy(new iam.PolicyStatement({
      actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
      resources: [`arn:${Aws.PARTITION}:logs:${Aws.REGION}:${Aws.ACCOUNT_ID}:log-group:${boxLogs.logGroupName}:log-stream:*`],
    }));
    execRole.addToPolicy(new iam.PolicyStatement({
      actions: ['ssm:GetParameter'],
      resources: [`arn:${Aws.PARTITION}:ssm:${Aws.REGION}:${Aws.ACCOUNT_ID}:parameter${BROKER_URL_PARAMETER}`],
    }));

    // ---- 利用者の秘密の鍵。1 つの鍵で、利用者ごとの分け方は鍵のポリシーの条件で決める。
    //      鍵のポリシーの root（AccountRootPrincipal）は、ルートユーザーではなく「このアカウント」を指し、可否を IAM に委ねる。
    //      root には鍵の管理だけを許し、Decrypt は許さない（root に kms:* を許すと、IAM で kms:* を持つ管理者が復号できる）。
    //      Encrypt は SSM 経由で、自分のタグ username と同じ利用者のパラメータに限って IAM に委ねる（入口の ID プールのロールが書く）。
    //      Decrypt は、実行ロールが、自分のタグ username と同じ利用者のパラメータを読むときだけ許す。
    const ssmService = `ssm.${Aws.REGION}.amazonaws.com`;
    const ownParameters = `arn:${Aws.PARTITION}:ssm:${Aws.REGION}:${Aws.ACCOUNT_ID}:parameter/gekko16/users/\${aws:PrincipalTag/username}/*`;
    const secretsKey = new kms.Key(this, 'SecretsKey', {
      alias: 'gekko16-secrets',
      description: 'gekko16 user secrets (claude.ai token, GitHub PAT). Only the owner execution role can decrypt',
      enableKeyRotation: true,
      pendingWindow: Duration.days(7),
      removalPolicy: RemovalPolicy.DESTROY,
      policy: new iam.PolicyDocument({
        statements: [
          new iam.PolicyStatement({
            sid: 'KeyAdministrationOnly',
            principals: [new iam.AccountRootPrincipal()],
            actions: [
              'kms:CreateAlias', 'kms:Describe*', 'kms:Enable*', 'kms:List*', 'kms:Put*', 'kms:Update*', 'kms:Revoke*',
              'kms:Disable*', 'kms:Get*', 'kms:Delete*', 'kms:TagResource', 'kms:UntagResource',
              'kms:ScheduleKeyDeletion', 'kms:CancelKeyDeletion', 'kms:RotateKeyOnDemand',
            ],
            resources: ['*'],
          }),
          new iam.PolicyStatement({
            sid: 'EncryptOwnParametersThroughSsm',
            principals: [new iam.AccountRootPrincipal()],
            actions: ['kms:Encrypt'],
            resources: ['*'],
            conditions: {
              StringEquals: { 'kms:ViaService': ssmService },
              StringLike: { 'kms:EncryptionContext:PARAMETER_ARN': ownParameters },
            },
          }),
        ],
      }),
    });
    // 復号は、名前が gekko16-exec- で始まるロール（実行ロール）が、自分のタグ username と同じ利用者のパラメータを読むときだけ。
    // Principal は root にして IAM に委ねるので、利用者が増えても鍵のポリシーは変わらない
    const execRolePattern = `arn:${Aws.PARTITION}:iam::${Aws.ACCOUNT_ID}:role/gekko16-exec-*`;
    secretsKey.addToResourcePolicy(new iam.PolicyStatement({
      sid: 'ExecutionRoleDecryptsOwnParameters',
      principals: [new iam.AccountRootPrincipal()],
      actions: ['kms:Decrypt'],
      resources: ['*'],
      conditions: {
        StringEquals: { 'kms:ViaService': ssmService },
        StringLike: { 'kms:EncryptionContext:PARAMETER_ARN': ownParameters },
        ArnLike: { 'aws:PrincipalArn': execRolePattern },
      },
    }));

    // ---- EFS: TLS が必須。ファイルシステムのポリシーが何も許さないので、匿名の NFS クライアントは入れず、
    //      IAM のポリシー（マウント用のロール、片付けの Lambda）で、決まったアクセスポイント経由だけ入る
    const fileSystem = new efs.FileSystem(this, 'Efs', {
      vpc,
      vpcSubnets: { subnets: vpc.publicSubnets },
      securityGroup: efsSg,
      encrypted: true,
      performanceMode: efs.PerformanceMode.GENERAL_PURPOSE,
      throughputMode: efs.ThroughputMode.ELASTIC,
      removalPolicy: RemovalPolicy.DESTROY,
      fileSystemPolicy: new iam.PolicyDocument({
        statements: [new iam.PolicyStatement({
          sid: 'DenyNonTls',
          effect: iam.Effect.DENY,
          principals: [new iam.AnyPrincipal()],
          actions: ['*'],
          resources: ['*'],
          conditions: { Bool: { 'aws:SecureTransport': 'false' } },
        })],
      }),
    });
    // 利用者のアクセスポイントは、利用者の初期化のときにワーカーが作る（パス /users/<Cognito の sub>。edge/app/worker.mjs の setup）。
    // 実行ロールには EFS の権限を与えない（実験 12）。マウントは、仲介が返すマウント用のロールの資格情報で行う

    // ---- 片付けの Lambda（実験 13）。利用者を消すときに、管理者が呼んで /users/<フォルダ> を消す。
    //      API ではファイルを消せないので、EFS を /users のアクセスポイントでマウントする。/users の持ち主は root なので、root で入る。
    //      呼べるのは、lambda:InvokeFunction を持つ管理者だけ（関数 URL もトリガーも付けない）
    const janitorAp = fileSystem.addAccessPoint('JanitorAp', {
      path: '/users',
      posixUser: { uid: '0', gid: '0' },
    });
    const janitorSg = new ec2.SecurityGroup(this, 'JanitorSg', {
      vpc, description: 'gekko16 EFS janitor: NFS to EFS only', allowAllOutbound: false,
    });
    janitorSg.addEgressRule(efsSg, ec2.Port.tcp(2049), 'NFS to EFS');
    efsSg.addIngressRule(janitorSg, ec2.Port.tcp(2049), 'NFS from the janitor');
    const janitorLogs = new logs.LogGroup(this, 'JanitorLogs', {
      logGroupName: '/gekko16/efs-janitor', retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY,
    });
    const janitor = new lambda.Function(this, 'Janitor', {
      functionName: 'gekko16-efs-janitor',
      description: 'gekko16: lists or deletes a user folder under /users on EFS (admin only)',
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(import.meta.dirname, '..', 'janitor')),
      timeout: Duration.minutes(5),
      memorySize: 256,
      vpc,
      vpcSubnets: { subnets: vpc.publicSubnets },
      allowPublicSubnet: true,
      securityGroups: [janitorSg],
      filesystem: lambda.FileSystem.fromEfsAccessPoint(janitorAp, '/mnt/users'),
      logGroup: janitorLogs,
    });
    janitor.addToRolePolicy(new iam.PolicyStatement({
      actions: ['elasticfilesystem:ClientRootAccess'],
      resources: [fileSystem.fileSystemArn],
      conditions: { StringEquals: { 'elasticfilesystem:AccessPointArn': janitorAp.accessPointArn } },
    }));

    // ---- 出口のコネクタ（VPC_EGRESS、ServiceManaged の公開 IPv4）
    const connectorRole = new iam.Role(this, 'ConnectorOperatorRole', {
      roleName: 'gekko16-connector-operator',
      // 条件を付けると引き受けに失敗する（実験 1 で確かめた）
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });
    const connectorPolicy = new iam.Policy(this, 'ConnectorOperatorPolicy', {
      roles: [connectorRole],
      statements: [
        new iam.PolicyStatement({
          actions: ['ec2:CreateNetworkInterface'],
          resources: ['arn:aws:ec2:*:*:network-interface/*', 'arn:aws:ec2:*:*:subnet/*', 'arn:aws:ec2:*:*:security-group/*'],
        }),
        new iam.PolicyStatement({
          actions: ['ec2:CreateTags'],
          resources: ['arn:aws:ec2:*:*:network-interface/*'],
          conditions: { StringEquals: { 'ec2:ManagedResourceOperator': 'network-connectors.lambda.amazonaws.com' } },
        }),
        new iam.PolicyStatement({ actions: ['ec2:AllocateAddress'], resources: ['arn:aws:ec2:*:*:elastic-ip/*'] }),
        new iam.PolicyStatement({
          actions: ['ec2:AssociateAddress'],
          resources: ['arn:aws:ec2:*:*:elastic-ip/*'],
          conditions: { StringLike: { 'aws:ResourceTag/aws:lambda:networkConnectorId': 'nc-*' } },
        }),
        new iam.PolicyStatement({
          actions: ['ec2:AllocateAddress', 'ec2:AssociateAddress'],
          resources: ['arn:aws:ec2:*:*:network-interface/*'],
          conditions: { StringEquals: { 'ec2:ManagedResourceOperator': 'network-connectors.lambda.amazonaws.com' } },
        }),
      ],
    });
    const connector = new lambda.CfnNetworkConnector(this, 'EgressConnector', {
      name: 'gekko16-egress',
      operatorRole: connectorRole.roleArn,
      configuration: {
        vpcEgressConfiguration: {
          subnetIds,
          securityGroupIds: [connectorSg.securityGroupId],
          networkProtocol: 'IPv4',
          associatedComputeResourceTypes: ['MicroVm'],
          elasticIpConfiguration: { type: 'ServiceManaged' },
        },
      },
    });
    connector.node.addDependency(connectorPolicy);
    // synth の警告「ElasticIpConfiguration was unexpected」は、CDK に同梱の検証の型が古いため。登録済みの型にはある

    // ---- MicroVM のイメージ。image/ を ZIP にして S3 に置き、Lambda がビルドする
    const imageAsset = new assets.Asset(this, 'ImageSource', {
      path: path.join(import.meta.dirname, '..', '..', 'image'),
    });
    const buildRole = new iam.Role(this, 'ImageBuildRole', {
      roleName: 'gekko16-image-build',
      assumedBy: lambdaTrust(),
      description: 'gekko16 MicroVM image build',
    });
    imageAsset.grantRead(buildRole);
    buildRole.addToPolicy(logsStatement);
    const hooks = {
      port: 9000,
      microvmImageHooks: { ready: 'ENABLED', readyTimeoutInSeconds: 300 },
      microvmHooks: {
        run: 'ENABLED', runTimeoutInSeconds: 10,
        resume: 'ENABLED', resumeTimeoutInSeconds: 10,
        suspend: 'ENABLED', suspendTimeoutInSeconds: 5,
        terminate: 'ENABLED', terminateTimeoutInSeconds: 5,
      },
    };
    const image = new lambda.CfnMicrovmImage(this, 'WorkspaceImage', {
      name: 'gekko16-workspace',
      description: 'gekko16 workspace: VS Code serve-web, Claude Code in Strands Box, EFS',
      baseImageArn: BASE_IMAGE_ARN,
      baseImageVersion: BASE_IMAGE_VERSION,
      buildRoleArn: buildRole.roleArn,
      codeArtifact: { uri: `s3://${imageAsset.s3BucketName}/${imageAsset.s3ObjectKey}` },
      // Box が新しい proc をマウントするのに要る（実験 1）。最小の権限ではない
      additionalOsCapabilities: ['ALL'],
      cpuConfigurations: [{ architecture: 'ARM_64' }],
      resources: [{ minimumMemoryInMiB: 4096 }],
      egressNetworkConnectors: [],
      environmentVariables: [],
      hooks,
      logging: { cloudWatch: { logGroup: microvmLogs.logGroupName } },
    });
    image.node.addDependency(buildRole);

    // ---- ワーカーが MicroVM の起動に使う、共通の設定（秘密は入れない）
    new ssm.StringParameter(this, 'WorkspaceConfig', {
      parameterName: WORKSPACE_CONFIG_PARAMETER,
      description: 'gekko16 workspace config shared by all users (no secrets)',
      stringValue: Stack.of(this).toJsonString({
        region: Aws.REGION,
        imageArn: image.attrImageArn,
        imageVersion: image.attrLatestActiveImageVersion,
        connectorArn: connector.attrArn,
        executionRoleArn: execRole.roleArn,
        fileSystemId: fileSystem.fileSystemId,
        logGroup: microvmLogs.logGroupName,
      }),
    });

    // ---- 起動の記録。RunMicrovm、CreateMicrovmAuthToken などは CloudTrail のデータイベントで、既定では残らない。
    //      MicroVM のイメージ（資源の型 AWS::Lambda::MicrovmImage）のデータイベントだけを、S3 と CloudWatch Logs に送る
    const trailBucket = new s3.Bucket(this, 'TrailBucket', {
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    const trailName = 'gekko16-microvm';
    const trailArn = `arn:${Aws.PARTITION}:cloudtrail:${Aws.REGION}:${Aws.ACCOUNT_ID}:trail/${trailName}`;
    const fromThisTrail = { StringEquals: { 'aws:SourceArn': trailArn } };
    trailBucket.addToResourcePolicy(new iam.PolicyStatement({
      principals: [new iam.ServicePrincipal('cloudtrail.amazonaws.com')],
      actions: ['s3:GetBucketAcl'], resources: [trailBucket.bucketArn], conditions: fromThisTrail,
    }));
    trailBucket.addToResourcePolicy(new iam.PolicyStatement({
      principals: [new iam.ServicePrincipal('cloudtrail.amazonaws.com')],
      actions: ['s3:PutObject'],
      resources: [trailBucket.arnForObjects(`AWSLogs/${Aws.ACCOUNT_ID}/*`)],
      conditions: { StringEquals: { 's3:x-amz-acl': 'bucket-owner-full-control', 'aws:SourceArn': trailArn } },
    }));
    const trailLogs = new logs.LogGroup(this, 'TrailLogs', {
      logGroupName: '/gekko16/cloudtrail', retention: logs.RetentionDays.ONE_WEEK, removalPolicy: RemovalPolicy.DESTROY,
    });
    const trailLogsRole = new iam.Role(this, 'TrailLogsRole', {
      assumedBy: new iam.ServicePrincipal('cloudtrail.amazonaws.com'),
    });
    trailLogsRole.addToPolicy(new iam.PolicyStatement({
      actions: ['logs:CreateLogStream', 'logs:PutLogEvents'], resources: [`${trailLogs.logGroupArn}`],
    }));
    const trail = new cloudtrail.CfnTrail(this, 'MicrovmTrail', {
      trailName,
      isLogging: true,
      s3BucketName: trailBucket.bucketName,
      cloudWatchLogsLogGroupArn: trailLogs.logGroupArn,
      cloudWatchLogsRoleArn: trailLogsRole.roleArn,
      isMultiRegionTrail: false,
      includeGlobalServiceEvents: false,
      enableLogFileValidation: true,
      advancedEventSelectors: [{
        name: 'Lambda MicroVM data events',
        fieldSelectors: [
          { field: 'eventCategory', equalTo: ['Data'] },
          { field: 'resources.type', equalTo: ['AWS::Lambda::MicrovmImage'] },
        ],
      }],
    });
    trail.node.addDependency(trailBucket.policy!);
    trail.node.addDependency(trailLogsRole);

    this.imageArn = image.attrImageArn;
    this.connectorArn = connector.attrArn;
    this.executionRoleArn = execRole.roleArn;
    this.secretsKeyArn = secretsKey.keyArn;
    this.fileSystemArn = fileSystem.fileSystemArn;
    this.fileSystemId = fileSystem.fileSystemId;

    new CfnOutput(this, 'ImageArn', { value: image.attrImageArn });
    new CfnOutput(this, 'ImageVersion', { value: image.attrLatestActiveImageVersion });
    new CfnOutput(this, 'ConnectorArn', { value: connector.attrArn });
    new CfnOutput(this, 'FileSystemId', { value: fileSystem.fileSystemId });
    new CfnOutput(this, 'JanitorFunction', { value: janitor.functionName });
  }
}
