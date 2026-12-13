// CDK のアプリの入口。利用者の一覧は、デプロイのときにコンテキストで渡す（リポジトリには書かない）。
//   npx cdk deploy -c users=alice,bob
import { App } from 'aws-cdk-lib';
import { WorkspaceStack } from '../lib/workspace-stack.ts';
import { EdgeStack } from '../lib/edge-stack.ts';

const app = new App();
const names = (key: string) => String(app.node.tryGetContext(key) ?? '').split(',').map((u) => u.trim()).filter((u) => u.length > 0);
const users = names('users');
// 閲覧だけの利用者（作業環境を持たない）。-c viewers=<名前>[,<名前>...]。省略できる
const viewers = names('viewers');
for (const u of [...users, ...viewers]) {
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(u)) {
    throw new Error(`利用者名 "${u}" は、英小文字・数字・ハイフンの 32 文字以内にする`);
  }
}
if (users.length === 0) {
  throw new Error('利用者を -c users=<名前>[,<名前>...] で渡す');
}

const workspace = new WorkspaceStack(app, 'Gekko16Workspace', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'ap-northeast-1' },
  description: 'gekko16 workspace (experiment 4): VPC egress, DNS Firewall, EFS, MicroVM image with VS Code and Strands Box',
  users,
});

// 入口（実験 6）: CloudFront、Cognito、起動のワーカー。-c idleSeconds=600 で、放置で止まるまでの時間を縮められる（試験用）
const num = (k: string) => (app.node.tryGetContext(k) ? Number(app.node.tryGetContext(k)) : undefined);
new EdgeStack(app, 'Gekko16Edge', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'ap-northeast-1' },
  description: 'gekko16 entrance (experiment 6): CloudFront, Cognito, and the MicroVM launcher',
  users,
  viewers,
  imageArn: workspace.imageArn,
  connectorArn: workspace.connectorArn,
  executionRoleArns: workspace.executionRoleArns,
  secretsKeyArn: workspace.secretsKeyArn,
  fileSystemArn: workspace.fileSystemArn,
  idleSeconds: num('idleSeconds'),
  refreshMinutes: num('refreshMinutes'),
  // GitHub との連携（実験 10）。GitHub App の Client ID（秘密ではない）。-c githubClientId=<Client ID>
  githubClientId: app.node.tryGetContext('githubClientId') || undefined,
});
