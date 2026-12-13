// CDK のアプリの入口。利用者はデプロイで渡さない（管理者が edge/admin-user.mjs で Cognito に登録し、利用者が画面で初期化する）。
//   npx cdk deploy Gekko16Workspace Gekko16Edge -c githubClientId=<Client ID>
import { App } from 'aws-cdk-lib';
import { WorkspaceStack } from '../lib/workspace-stack.ts';
import { EdgeStack } from '../lib/edge-stack.ts';

const app = new App();
if (app.node.tryGetContext('users') || app.node.tryGetContext('viewers')) {
  throw new Error('-c users と -c viewers は使わない。利用者は edge/admin-user.mjs で登録する');
}

const workspace = new WorkspaceStack(app, 'Gekko16Workspace', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'ap-northeast-1' },
  description: 'gekko16 workspace (experiment 4): VPC egress, DNS Firewall, EFS, MicroVM image with VS Code and Strands Box',
});

// 入口（実験 6）: CloudFront、Cognito、起動のワーカー。-c idleSeconds=600 で、放置で止まるまでの時間を縮められる（試験用）
const num = (k: string) => (app.node.tryGetContext(k) ? Number(app.node.tryGetContext(k)) : undefined);
new EdgeStack(app, 'Gekko16Edge', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'ap-northeast-1' },
  description: 'gekko16 entrance (experiment 6): CloudFront, Cognito, and the MicroVM launcher',
  imageArn: workspace.imageArn,
  connectorArn: workspace.connectorArn,
  executionRoleArn: workspace.executionRoleArn,
  secretsKeyArn: workspace.secretsKeyArn,
  fileSystemArn: workspace.fileSystemArn,
  fileSystemId: workspace.fileSystemId,
  idleSeconds: num('idleSeconds'),
  refreshMinutes: num('refreshMinutes'),
  // GitHub との連携（実験 10）。GitHub App の Client ID（秘密ではない）。-c githubClientId=<Client ID>
  githubClientId: app.node.tryGetContext('githubClientId') || undefined,
});
