// ワーカー: SQS（FIFO、グループ = 利用者名）のメッセージを 1 件ずつ処理する。
//   start   … MicroVM を起動・再開し、RUNNING を待って、トークンを KVS に書き、更新を予約する
//   refresh … RUNNING ならトークンを発行し直して KVS に書き、次を予約する。そうでなければ KVS の行を消す
//   setup   … 利用者の初期化。本人の EFS のアクセスポイント（パス /users/<Cognito の sub>）を作り、利用者の表に ready を書く
// 起動したら、MicroVM の表に「ID → 利用者」を書く。仲介は、この記録で呼び出し元の MicroVM の利用者を決める（実験 13）。
// MicroVM の操作は、操作用のロールを利用者名の SourceIdentity で引き受けて行う（CloudTrail で利用者を辿るため）。
import { STSClient, AssumeRoleCommand } from '@aws-sdk/client-sts';
import {
  LambdaMicrovmsClient, GetMicrovmCommand, RunMicrovmCommand, ResumeMicrovmCommand, CreateMicrovmAuthTokenCommand,
} from '@aws-sdk/client-lambda-microvms';
import {
  SchedulerClient, CreateScheduleCommand, UpdateScheduleCommand,
} from '@aws-sdk/client-scheduler';
import { EFSClient, CreateAccessPointCommand, DescribeAccessPointsCommand } from '@aws-sdk/client-efs';
import { GetParameterCommand } from '@aws-sdk/client-ssm';
import { SQSClient, ChangeMessageVisibilityCommand } from '@aws-sdk/client-sqs';
import {
  NAME, SUB, config, ssm, getUser, readState, writeState, writeSetup, recordMicrovm, updateKvs, routeKeys, log,
} from './lib.mjs';

const PORT = 8000;
const TOKEN_MINUTES = 60;
const REFRESH_MINUTES = Number(process.env.REFRESH_MINUTES ?? 45);
const IDLE_SECONDS = Number(process.env.IDLE_SECONDS ?? 3600);
const sts = new STSClient({});
const scheduler = new SchedulerClient({});
const efs = new EFSClient({});
const sqs = new SQSClient({});
// 失敗した依頼を渡し直すまでの時間。待ち行列の既定（16 分）のままだと、同じ利用者の後ろの依頼がその間ずっと止まる
const RETRY_SECONDS = 15;

let cachedWorkspace;
async function workspaceConfig() {
  if (!cachedWorkspace) {
    const { workspaceConfigParameter } = await config();
    const p = await ssm.send(new GetParameterCommand({ Name: workspaceConfigParameter }));
    cachedWorkspace = JSON.parse(p.Parameter.Value);
  }
  return cachedWorkspace;
}

async function microvmsFor(user) {
  const { operatorRoleArn } = await config();
  const r = await sts.send(new AssumeRoleCommand({
    RoleArn: operatorRoleArn, RoleSessionName: user, SourceIdentity: user, DurationSeconds: 900,
  }));
  const c = r.Credentials;
  return new LambdaMicrovmsClient({
    credentials: { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken },
  });
}

async function getMicrovm(mv, id) {
  try {
    return await mv.send(new GetMicrovmCommand({ microvmIdentifier: id }));
  } catch (e) {
    if (e.name === 'ResourceNotFoundException') return null;
    throw e;
  }
}

async function waitFor(mv, id, wanted, seconds = 600) {
  const until = Date.now() + seconds * 1000;
  for (;;) {
    const vm = await getMicrovm(mv, id);
    if (!vm || ['TERMINATING', 'TERMINATED'].includes(vm.state)) return vm;
    if (wanted.includes(vm.state)) return vm;
    if (Date.now() > until) throw new Error(`${id} が ${wanted.join('/')} にならない（${vm.state}）`);
    await new Promise((r) => setTimeout(r, 3000));
  }
}

async function launch(mv, user, sub, accessPointId) {
  const c = await workspaceConfig();
  const vm = await mv.send(new RunMicrovmCommand({
    imageIdentifier: c.imageArn,
    imageVersion: c.imageVersion,
    executionRoleArn: c.executionRoleArn,
    egressNetworkConnectors: [c.connectorArn],
    idlePolicy: { maxIdleDurationSeconds: IDLE_SECONDS, suspendedDurationSeconds: 28800, autoResumeEnabled: true },
    logging: { cloudWatch: { logGroup: c.logGroup } },
    maximumDurationInSeconds: 28800,
    runHookPayload: JSON.stringify({ user, sub, region: c.region, fileSystemId: c.fileSystemId, accessPointId }),
  }));
  // すぐに記録する。ランチャーのマウントは、この記録が引けるまで仲介が待つ
  await recordMicrovm(vm.microvmId, user, sub, accessPointId);
  log({ event: 'run', user, microvmId: vm.microvmId, imageVersion: c.imageVersion, accessPoint: accessPointId });
  return vm;
}

// 本人の MicroVM を RUNNING にする（止まっていれば再開し、使えなければ新しく起動する）
async function ensureRunning(mv, user, sub, accessPointId) {
  const saved = await readState(user);
  let vm = saved?.microvmId ? await getMicrovm(mv, saved.microvmId) : null;
  if (vm?.state === 'PENDING') vm = await waitFor(mv, vm.microvmId, ['RUNNING']);
  if (vm?.state === 'SUSPENDING') vm = await waitFor(mv, vm.microvmId, ['SUSPENDED']);
  if (vm?.state === 'SUSPENDED') {
    await writeState(user, { microvmId: vm.microvmId, endpoint: vm.endpoint, phase: 'resuming' });
    // 記録の期限を延ばす（一時停止が長引いても、再開の後に仲介が引けるように）
    await recordMicrovm(vm.microvmId, user, sub, accessPointId);
    log({ event: 'resume', user, microvmId: vm.microvmId });
    await mv.send(new ResumeMicrovmCommand({ microvmIdentifier: vm.microvmId }));
    vm = await waitFor(mv, vm.microvmId, ['RUNNING']);
  }
  if (vm?.state === 'RUNNING') return vm;
  if (vm) log({ event: 'previous-unusable', user, microvmId: vm.microvmId, state: vm.state, reason: vm.stateReason });
  const started = await launch(mv, user, sub, accessPointId);
  await writeState(user, { microvmId: started.microvmId, endpoint: started.endpoint, phase: 'starting' });
  vm = started.state === 'RUNNING' ? started : await waitFor(mv, started.microvmId, ['RUNNING']);
  if (vm?.state !== 'RUNNING') throw new Error(`起動に失敗した: ${started.microvmId} ${vm?.state} ${vm?.stateReason ?? ''}`);
  return vm;
}

async function publishRoute(mv, user, vm) {
  const t = await mv.send(new CreateMicrovmAuthTokenCommand({
    microvmIdentifier: vm.microvmId, expirationInMinutes: TOKEN_MINUTES, allowedPorts: [{ port: PORT }],
  }));
  const token = Object.values(t.authToken ?? {})[0];
  if (!token) throw new Error('認証トークンが空');
  const host = vm.endpoint.replace(/^https:\/\//, '').replace(/\/+$/, '');
  const k = routeKeys(user);
  await updateKvs({ puts: [{ Key: k.target, Value: host }, { Key: k.token, Value: token }] });
  await writeState(user, { microvmId: vm.microvmId, endpoint: vm.endpoint, phase: 'ready', tokenIssuedAt: new Date().toISOString() });
  log({ event: 'route', user, microvmId: vm.microvmId, tokenLength: token.length });
}

async function withdrawRoute(user, vm, why) {
  const k = routeKeys(user);
  await updateKvs({ deletes: [k.target, k.token] });
  await writeState(user, { microvmId: vm?.microvmId ?? null, endpoint: vm?.endpoint ?? null, phase: 'stopped', why });
  log({ event: 'withdraw', user, microvmId: vm?.microvmId ?? null, why });
}

// 次の更新を 1 回だけ予約する。名前は利用者ごとに 1 つなので、予約の連鎖は 1 本に保たれる
async function scheduleRefresh(user) {
  const { queueArn, schedulerRoleArn, scheduleGroup } = await config();
  const at = new Date(Date.now() + REFRESH_MINUTES * 60 * 1000).toISOString().slice(0, 19);
  const input = {
    Name: `refresh-${user}`, GroupName: scheduleGroup,
    ScheduleExpression: `at(${at})`, ScheduleExpressionTimezone: 'UTC',
    FlexibleTimeWindow: { Mode: 'OFF' }, ActionAfterCompletion: 'DELETE',
    Target: {
      Arn: queueArn, RoleArn: schedulerRoleArn,
      Input: JSON.stringify({ action: 'refresh', user }),
      SqsParameters: { MessageGroupId: user },
    },
  };
  try {
    await scheduler.send(new UpdateScheduleCommand(input));
  } catch (e) {
    if (e.name !== 'ResourceNotFoundException') throw e;
    await scheduler.send(new CreateScheduleCommand(input));
  }
  log({ event: 'scheduled', user, at });
}

// 初期化: 本人のアクセスポイントを作る。ClientToken は画面の Lambda が初期化ごとに決めた値で、
// SQS が同じメッセージを渡し直しても、アクセスポイントは 1 つにとどまる。
// タグは付けない（付けるとワーカーに TagResource が要る）。利用者との対応は、利用者の表の accessPointId で持つ。
// パスは Cognito の sub（アカウントごとの ID）で決まる。同じ名前で登録し直した人には、前の人のファイルは見えない
const SETUP_TOKEN = /^[A-Za-z0-9-]{16,64}$/;
async function setup(user, sub, token) {
  if (!SETUP_TOKEN.test(token ?? '')) throw new Error('初期化のトークンの形が正しくない');
  if (!SUB.test(sub ?? '')) throw new Error('sub の形が正しくない');
  const { fileSystemId } = await config();
  const r = await efs.send(new CreateAccessPointCommand({
    ClientToken: token,
    FileSystemId: fileSystemId,
    PosixUser: { Uid: 1000, Gid: 1000 },
    RootDirectory: { Path: `/users/${sub}`, CreationInfo: { OwnerUid: 1000, OwnerGid: 1000, Permissions: '750' } },
  }));
  const id = r.AccessPointId;
  for (let i = 0; i < 40; i++) {
    const d = await efs.send(new DescribeAccessPointsCommand({ AccessPointId: id }));
    const state = d.AccessPoints?.[0]?.LifeCycleState;
    if (state === 'available') {
      await writeSetup(user, { setup: 'ready', accessPointId: id });
      log({ event: 'setup', user, accessPoint: id, path: `/users/${sub}` });
      return;
    }
    if (state !== 'creating') throw new Error(`アクセスポイント ${id} が使えない（${state}）`);
    await new Promise((res) => setTimeout(res, 3000));
  }
  throw new Error(`アクセスポイント ${id} が使えるようにならない`);
}

async function handle(message) {
  const { action, user } = message;
  const item = NAME.test(user ?? '') ? await getUser(user) : null;
  if (!item?.member) {
    log({ event: 'rejected', user: String(user).slice(0, 40), action, why: 'not-member' });
    return;
  }
  if (action === 'setup') {
    // 表のトークンと違う依頼は、押し直す前の古い依頼なので捨てる
    if (item.setup !== 'running' || item.setupToken !== message.token) {
      log({ event: 'rejected', user, action, why: item.setup !== 'running' ? `setup-${item.setup}` : 'setup-stale-token' });
      return;
    }
    await setup(user, item.sub, message.token);
    return;
  }
  if (item.setup !== 'ready' || !item.accessPointId) {
    log({ event: 'rejected', user, action, why: `setup-${item.setup}` });
    return;
  }
  const mv = await microvmsFor(user);
  if (action === 'start') {
    const vm = await ensureRunning(mv, user, item.sub, item.accessPointId);
    await publishRoute(mv, user, vm);
    await scheduleRefresh(user);
  } else if (action === 'refresh') {
    const saved = await readState(user);
    const vm = saved?.microvmId ? await getMicrovm(mv, saved.microvmId) : null;
    if (vm?.state === 'RUNNING') {
      await publishRoute(mv, user, vm);
      await scheduleRefresh(user);
    } else {
      await withdrawRoute(user, vm, vm?.state ?? 'missing');
    }
  } else {
    log({ event: 'unknown-action', user, action: String(action).slice(0, 40) });
  }
}

export async function handler(event) {
  const failures = [];
  for (const record of event.Records ?? []) {
    let message;
    try {
      message = JSON.parse(record.body);
      await handle(message);
    } catch (e) {
      log({ event: 'error', messageId: record.messageId, name: e.name, message: String(e.message).slice(0, 300) });
      // 初期化の失敗は、渡し直させない。画面に失敗を出し、利用者がボタンで押し直す。
      // 渡し直させると、FIFO の同じグループ（同じ利用者）の後ろの依頼が、見えない時間（16 分）の間ずっと止まる
      if (message?.action === 'setup' && NAME.test(message.user ?? '')) {
        await writeSetup(message.user, { setup: 'error', why: e.name }).catch(() => {});
        continue;
      }
      failures.push({ itemIdentifier: record.messageId });
      await sqs.send(new ChangeMessageVisibilityCommand({
        QueueUrl: (await config()).queueUrl, ReceiptHandle: record.receiptHandle, VisibilityTimeout: RETRY_SECONDS,
      })).catch((err) => log({ event: 'retry-delay-failed', name: err.name }));
      // 起動待ちの画面に失敗を見せる（SQS が渡し直すので、次の試みで上書きされうる）
      if (message?.action === 'start' && NAME.test(message.user ?? '')) {
        const saved = await readState(message.user).catch(() => null);
        await writeState(message.user, { ...(saved ?? {}), phase: 'error', why: e.name }).catch(() => {});
      }
    }
  }
  return { batchItemFailures: failures };
}
