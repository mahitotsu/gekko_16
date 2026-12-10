// CDK のアプリの入口。利用者の一覧は、デプロイのときにコンテキストで渡す（リポジトリには書かない）。
//   npx cdk deploy -c users=alice,bob
import { App } from 'aws-cdk-lib';
import { WorkspaceStack } from '../lib/workspace-stack.ts';

const app = new App();
const raw = String(app.node.tryGetContext('users') ?? '');
const users = raw.split(',').map((u) => u.trim()).filter((u) => u.length > 0);
for (const u of users) {
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(u)) {
    throw new Error(`利用者名 "${u}" は、英小文字・数字・ハイフンの 32 文字以内にする`);
  }
}
if (users.length === 0) {
  throw new Error('利用者を -c users=<名前>[,<名前>...] で渡す');
}

new WorkspaceStack(app, 'Gekko16Workspace', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: 'ap-northeast-1' },
  description: 'gekko16 workspace (experiment 4): VPC egress, DNS Firewall, EFS, MicroVM image with VS Code and Strands Box',
  users,
});
