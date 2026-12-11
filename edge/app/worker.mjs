// ワーカー: SQS（FIFO、グループ = 利用者名）のメッセージを 1 件ずつ処理する。
//   start   … MicroVM を起動・再開し、RUNNING を待って、トークンを KVS に書き、更新を予約する
//   refresh … RUNNING ならトークンを発行し直して KVS に書き、次を予約する。そうでなければ KVS の行を消す
// MicroVM の操作は、操作用のロールを利用者名の SourceIdentity で引き受けて行う（CloudTrail で利用者を辿るため）。
import { STSClient, AssumeRoleCommand } from '@aws-sdk/client-sts';
import {
  LambdaMicrovmsClient, GetMicrovmCommand, RunMicrovmCommand, ResumeMicrovmCommand, CreateMicrovmAuthTokenCommand,
} from '@aws-sdk/client-lambda-microvms';
import {
  SchedulerClient, CreateScheduleCommand, UpdateScheduleCommand,
} from '@aws-sdk/client-scheduler';
import { GetParameterCommand } from '@aws-sdk/client-ssm';
import { NAME, config, ssm, readState, writeState, updateKvs, routeKeys, log } from './lib.mjs';

const PORT = 8000;
const TOKEN_MINUTES = 60;
const REFRESH_MINUTES = Number(process.env.REFRESH_MINUTES ?? 45);
const IDLE_SECONDS = Number(process.env.IDLE_SECONDS ?? 3600);
const sts = new STSClient({});
const scheduler = new SchedulerClient({});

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

async function launch(mv, user) {
  const p = await ssm.send(new GetParameterCommand({ Name: `/gekko16/users/${user}/config` }));
  const c = JSON.parse(p.Parameter.Value);
  const vm = await mv.send(new RunMicrovmCommand({
    imageIdentifier: c.imageArn,
    imageVersion: c.imageVersion,
    executionRoleArn: c.executionRoleArn,
    egressNetworkConnectors: [c.connectorArn],
    idlePolicy: { maxIdleDurationSeconds: IDLE_SECONDS, suspendedDurationSeconds: 28800, autoResumeEnabled: true },
    logging: { cloudWatch: { logGroup: c.logGroup } },
    maximumDurationInSeconds: 28800,
    runHookPayload: JSON.stringify({ user, region: c.region, fileSystemId: c.fileSystemId, accessPointId: c.accessPointId }),
  }));
  log({ event: 'run', user, microvmId: vm.microvmId, imageVersion: c.imageVersion });
  return vm;
}

// 本人の MicroVM を RUNNING にする。proxy/gekko16-connect.mjs の ensureMicrovm と同じ手順
async function ensureRunning(mv, user) {
  const saved = await readState(user);
  let vm = saved?.microvmId ? await getMicrovm(mv, saved.microvmId) : null;
  if (vm?.state === 'PENDING') vm = await waitFor(mv, vm.microvmId, ['RUNNING']);
  if (vm?.state === 'SUSPENDING') vm = await waitFor(mv, vm.microvmId, ['SUSPENDED']);
  if (vm?.state === 'SUSPENDED') {
    await writeState(user, { microvmId: vm.microvmId, endpoint: vm.endpoint, phase: 'resuming' });
    log({ event: 'resume', user, microvmId: vm.microvmId });
    await mv.send(new ResumeMicrovmCommand({ microvmIdentifier: vm.microvmId }));
    vm = await waitFor(mv, vm.microvmId, ['RUNNING']);
  }
  if (vm?.state === 'RUNNING') return vm;
  if (vm) log({ event: 'previous-unusable', user, microvmId: vm.microvmId, state: vm.state, reason: vm.stateReason });
  const started = await launch(mv, user);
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

async function handle(message) {
  const { action, user } = message;
  const { users } = await config();
  if (!NAME.test(user ?? '') || !users.includes(user)) {
    log({ event: 'rejected', user: String(user).slice(0, 40), action });
    return;
  }
  const mv = await microvmsFor(user);
  if (action === 'start') {
    const vm = await ensureRunning(mv, user);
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
      failures.push({ itemIdentifier: record.messageId });
      // 起動待ちの画面に失敗を見せる（SQS が渡し直すので、次の試みで上書きされうる）
      if (message?.action === 'start' && NAME.test(message.user ?? '')) {
        const saved = await readState(message.user).catch(() => null);
        await writeState(message.user, { ...(saved ?? {}), phase: 'error', why: e.name }).catch(() => {});
      }
    }
  }
  return { batchItemFailures: failures };
}
