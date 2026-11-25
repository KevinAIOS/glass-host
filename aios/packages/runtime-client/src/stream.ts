import {defaultRuntimeTimers, type RuntimeTimers} from "./types.js";
import {RuntimeClientError} from './errors.js';
import {isRuntimeEvent, toFormalOutput} from './events.js';
import type {ActivityAccepted, ActivityMessage, ActivityReattach, ActivityStart, AudioPut, CapabilityName, ImageAccepted, ImagePut, JsonObject, MediaAccepted, RuntimeEvent, RuntimeSnapshot, RuntimeSocket, StreamOptions, VisualPut} from './types.js';

type Pending = {accept: (message: JsonObject) => unknown; resolve: (value: unknown) => void; reject: (error: RuntimeClientError) => void; timer: unknown; mutation: boolean};
const NO_MATCH = Symbol('no match');

/** One command in flight: the v1 stream protocol does not correlate error replies. */
export class RuntimeSessionStream {
  private pending?: Pending;
  private queue: Promise<unknown> = Promise.resolve();
  private queued = 0;
  private closed = false;
  private replayBuffer: RuntimeEvent[] | null = [];
  private seen = new Set<string>();
  private initialCursor: number;
  private currentCursor: number;
  private readonly opened: Promise<void>;
  private rejectOpen!: (error: RuntimeClientError) => void;
  constructor(
    readonly sessionId: string,
    private readonly socket: RuntimeSocket,
    private readonly options: StreamOptions,
    private readonly timeoutMs: number,
    private readonly requireCapability: (name: CapabilityName) => Promise<void>,
    private readonly timers: RuntimeTimers = defaultRuntimeTimers,
  ) {
    this.initialCursor = options.afterSequence ?? 0;
    this.currentCursor = this.initialCursor;
    this.opened = new Promise<void>((resolve, reject) => {
      this.rejectOpen = reject;
      const timer = this.timers.setTimeout(() => {const error = new RuntimeClientError('SOCKET_OPEN_TIMEOUT', 'WebSocket connection timed out'); reject(error); this.close()}, timeoutMs);
      const opened = () => {this.timers.clearTimeout(timer); resolve()};
      socket.onopen = opened;
      socket.onclose = event => {
        this.timers.clearTimeout(timer); this.closed = true;
        const error = new RuntimeClientError('SOCKET_CLOSED', 'WebSocket closed; query Runtime before resubmitting commands', {detail: event, outcomeUnknown: this.pending?.mutation ?? false});
        reject(error); this.failPending(error); this.invoke(() => options.onClose?.(event));
      };
      if (socket.readyState === 1) opened();
      else if (socket.readyState > 1) {this.timers.clearTimeout(timer); reject(new RuntimeClientError('SOCKET_CLOSED', 'WebSocket is already closed')); this.closed = true}
    });
    socket.onmessage = message => this.receive(message.data);
    socket.onerror = () => this.fail(new RuntimeClientError('SOCKET_ERROR', 'WebSocket transport failed', {outcomeUnknown: this.pending?.mutation ?? false}));
  }
  get afterSequence() {return this.currentCursor}
  get isClosed() {return this.closed}
  async ready() {await this.opened; await this.resume(this.initialCursor)}
  close() {
    if (this.closed) return;
    this.closed = true;
    const error = new RuntimeClientError('SOCKET_CLOSED', 'WebSocket closed', {outcomeUnknown: this.pending?.mutation ?? false});
    this.rejectOpen(error); this.failPending(error); this.socket.close(1000, 'client closed');
  }
  private invoke(callback: () => void) {
    try {callback()} catch {try {this.options.onError?.(new RuntimeClientError('LISTENER_ERROR', 'A stream listener threw an error'))} catch { /* Listener ownership remains with the caller. */ }}
  }
  private failPending(error: RuntimeClientError) {
    if (!this.pending) return;
    const pending = this.pending; this.pending = undefined; this.timers.clearTimeout(pending.timer); pending.reject(error);
  }
  private fail(error: RuntimeClientError) {
    this.failPending(error); this.rejectOpen(error);
    this.invoke(() => this.options.onError?.(error)); this.close();
  }
  private receive(raw: unknown) {
    let message: JsonObject;
    try {
      if (typeof raw !== 'string') throw new Error('text frame required');
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('object required');
      message = parsed as JsonObject;
    } catch {this.fail(new RuntimeClientError('INVALID_STREAM_MESSAGE', 'Runtime sent an invalid JSON text frame', {outcomeUnknown: this.pending?.mutation ?? false})); return}
    if (message.type === 'error') {
      const value = message.error && typeof message.error === 'object' ? message.error as JsonObject : {};
      this.fail(new RuntimeClientError(typeof value.code === 'string' ? value.code : 'STREAM_ERROR', typeof value.message === 'string' ? value.message : 'Runtime rejected a stream command', {retryable: value.retryable === true, detail: value}));
      return;
    }
    if (isRuntimeEvent(message) && message.session_id !== this.sessionId) {
      this.fail(new RuntimeClientError('SESSION_IDENTITY_MISMATCH', 'Runtime event belongs to another session')); return;
    }
    if (this.pending) {
      const value = this.pending.accept(message);
      if (value !== NO_MATCH) {
        const pending = this.pending; this.pending = undefined; this.timers.clearTimeout(pending.timer); pending.resolve(value);
      }
    }
    if (isRuntimeEvent(message)) {
      if (this.replayBuffer) this.replayBuffer.push(message);
      else this.deliver(message, false);
    } else this.invoke(() => this.options.onMessage?.(message));
  }
  private deliver(event: RuntimeEvent, replayed: boolean) {
    if (event.sequence <= this.initialCursor || this.seen.has(event.event_id)) return;
    this.seen.add(event.event_id);
    // Event IDs provide deduplication; this is transport state, never conversation history.
    if (this.seen.size > 16_384) this.seen.delete(this.seen.values().next().value!);
    this.currentCursor = Math.max(this.currentCursor, event.sequence);
    if (event.visibility !== 'public') return;
    this.invoke(() => this.options.onEvent?.(event, {replayed}));
    const output = toFormalOutput(event, replayed);
    if (output) this.invoke(() => this.options.onOutput?.(output));
  }
  private serial<T>(operation: () => Promise<T>): Promise<T> {
    if (this.queued >= 32) return Promise.reject(new RuntimeClientError('CLIENT_BACKPRESSURE', 'Await command acknowledgement before submitting more frames'));
    this.queued += 1;
    const result = this.queue.then(() => {
      if (this.closed) throw new RuntimeClientError('SOCKET_CLOSED', 'Connect a new stream and query state before submitting commands');
      return operation();
    });
    this.queue = result.catch(() => undefined);
    return result.finally(() => {this.queued -= 1});
  }
  private exchange<T>(commands: JsonObject[], accept: (message: JsonObject) => T | typeof NO_MATCH, mutation = true): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.pending = {
        accept, resolve: value => resolve(value as T), reject, mutation,
        timer: this.timers.setTimeout(() => this.fail(new RuntimeClientError('COMMAND_TIMEOUT', 'Acknowledgement timed out; query Runtime before resubmitting', {outcomeUnknown: mutation})), this.timeoutMs),
      };
      try {for (const command of commands) this.socket.send(JSON.stringify(command))} catch {
        this.fail(new RuntimeClientError('SOCKET_SEND_FAILED', 'Command delivery is uncertain; query Runtime before resubmitting', {outcomeUnknown: mutation}));
      }
    });
  }
  private command<T>(command: JsonObject, replyType: string, matches: (reply: JsonObject) => boolean = () => true): Promise<T> {
    return this.serial(() => this.exchange<T>([command], message => message.type === replyType && matches(message) ? message as T : NO_MATCH));
  }
  private getSnapshot(prelude: JsonObject[] = [], mutation = false): Promise<RuntimeSnapshot> {
    let permission: JsonObject | undefined;
    let approvals: JsonObject | undefined;
    let activity: JsonObject | undefined;
    return this.exchange([...prelude, {type: 'session.runtime.snapshot.get'}], message => {
      if (message.type === 'session.permission_mode.snapshot') permission = message;
      if (message.type === 'tool.approval.snapshot') approvals = message;
      if (message.type === 'agent.activity.snapshot') activity = message;
      if (!permission || !approvals || !activity) return NO_MATCH;
      return {permission_mode: permission.mode, approvals: approvals.requests, activity: activity.activity, source: activity.source} as RuntimeSnapshot;
    }, mutation);
  }
  /** Snapshot acts as a replay barrier; initial/resumed output is marked replayed and must not be spoken. */
  resume(afterSequence = this.currentCursor): Promise<RuntimeSnapshot> {
    if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) return Promise.reject(new RuntimeClientError('INVALID_CURSOR', 'afterSequence must be a non-negative integer'));
    return this.serial(async () => {
      this.replayBuffer = [];
      const snapshot = await this.getSnapshot([{type: 'stream.resume', after_sequence: afterSequence}]);
      const events = this.replayBuffer; this.replayBuffer = null;
      for (const event of events.sort((a, b) => a.sequence - b.sequence)) this.deliver(event, true);
      return snapshot;
    });
  }
  snapshot() {return this.serial(() => this.getSnapshot())}
  putImage(command: ImagePut): Promise<ImageAccepted> {
    const {client_payload_id, ...data} = command;
    return this.command({type: 'payload.image.put', client_payload_id, data}, 'payload.image.accepted', reply => reply.client_payload_id === client_payload_id);
  }
  async startActivity(data: ActivityStart): Promise<ActivityAccepted> {
    if (data.source.kind === 'glass_live') await this.requireCapability('glass_live');
    if (data.request_id) await this.requireCapability('idempotent_activity_start');
    return this.command({type: 'agent.activity.start', data}, 'agent.activity.accepted');
  }
  messageActivity(data: ActivityMessage): Promise<{type: 'agent.activity.message.accepted'; client_message_id: string; activity_id: string}> {
    return this.command({type: 'agent.activity.message', data}, 'agent.activity.message.accepted', reply => reply.client_message_id === data.client_message_id && reply.activity_id === data.activity_id);
  }
  reattachActivity(data: ActivityReattach): Promise<ActivityAccepted> {
    return this.command({type: 'agent.activity.reattach', data}, 'agent.activity.reattached', reply => !!reply.activity && (reply.activity as JsonObject).activity_id === data.activity_id);
  }
  putVisual(data: VisualPut): Promise<MediaAccepted> {
    return this.command({type: 'source.visual.put', data}, 'source.visual.accepted', reply => reply.sequence === data.sequence);
  }
  putAudio(data: AudioPut): Promise<MediaAccepted> {
    return this.command({type: 'source.audio.put', data}, 'source.audio.accepted', reply => reply.sequence === data.sequence);
  }
  decideApproval(approvalId: string, decision: 'allow_once' | 'reject'): Promise<{type: 'tool.approval.decision.accepted'; approval_id: string; decision: 'allow_once' | 'reject'}> {
    return this.command({type: 'tool.approval.decide', data: {approval_id: approvalId, decision}}, 'tool.approval.decision.accepted', reply => reply.approval_id === approvalId && reply.decision === decision);
  }
  /** Confirms through a snapshot after the server processes stop; never equates send with success. */
  stopActivity(activityId: string): Promise<RuntimeSnapshot> {
    return this.serial(async () => {
      const snapshot = await this.getSnapshot([{type: 'agent.activity.stop', activity_id: activityId}], true);
      if (snapshot.activity?.activity_id === activityId && snapshot.activity.status === 'active') throw new RuntimeClientError('ACTIVITY_STOP_UNCONFIRMED', 'Runtime still reports the Activity active', {outcomeUnknown: true});
      return snapshot;
    });
  }
  /** Source settlement is independent of Activity termination. */
  endSource(activityId: string, source?: {source_id: string; generation: number}): Promise<RuntimeSnapshot> {
    return this.serial(async () => {
      const snapshot = await this.getSnapshot([{type: 'source.ended', activity_id: activityId, ...source}], true);
      if (snapshot.activity?.activity_id === activityId && snapshot.source?.status !== 'settled') throw new RuntimeClientError('SOURCE_END_UNCONFIRMED', 'Runtime has not confirmed source settlement', {outcomeUnknown: true});
      return snapshot;
    });
  }
}
