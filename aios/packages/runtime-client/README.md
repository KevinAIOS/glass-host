# @aios/runtime-client

Portable TypeScript client for the public AIOS2 Runtime HTTP and WebSocket protocol. Version `0.1.0-d21.1`, D21 contract `d21.v1`. The package has no runtime dependencies and does not import Python, databases, native modules, filesystem or platform SDKs. The Runtime remains the only authority for session history and execution.

## Build, package and verify

From `AIOSGlass`:

```sh
bun node_modules/typescript/bin/tsc -p aios/packages/runtime-client/tsconfig.json
bun test aios/tests/d21-runtime-client.test.ts aios/tests/d21-runtime-client-package.test.ts
cd aios/packages/runtime-client
npm pack --ignore-scripts
```

The package consumer test builds and packs the package, installs the tarball into a temporary directory without network access, imports it in Node ESM, and checks the exported types against a browser consumer. `dist` contains ESM JavaScript and declarations. Install the generated `aios-runtime-client-0.1.0-d21.1.tgz` into a consuming project. React Native's export resolves to the same dependency-free ESM implementation.

An optional integration test starts the **actual Python Runtime** with a fake provider and temporary state, exercises real HTTP/WS protocols, then terminates the process and removes its state:

```sh
AIOS2_BACKEND_ROOT=/absolute/path/AIOS2.0/backend \
  bun test aios/tests/d21-runtime-client-integration.test.ts
```

That test verifies transport and Runtime behavior; it does not claim real model or glasses hardware validation.

## Connect through Glass Gateway

Use the Gateway origin as `baseUrl`, without `/api/v1`. HTTP uses `Authorization: Bearer <device token>`. Persistent device credentials stay in the Host's credential store; the current Android Host uses MMKV and does not claim hardware-backed storage. Runtime/model keys do not belong in this client.

```ts
import {RuntimeClient} from '@aios/runtime-client';

const client = new RuntimeClient({
  baseUrl: gatewayOrigin,
  token: () => secureStore.readDeviceToken(),
  socketFactory: async ({url, sessionId, headers}) => {
    const response = await fetch(`${gatewayOrigin}/v1/connector/stream-tickets`, {
      method: 'POST',
      headers: {...headers, 'Content-Type': 'application/json'},
      body: JSON.stringify({kind: 'runtime', sessionId}),
    });
    if (!response.ok) throw new Error(`Ticket HTTP ${response.status}`);
    const {ticket} = await response.json();
    return new WebSocket(`${url}?ticket=${encodeURIComponent(ticket)}`);
  },
});
```

The ticket is a short-lived single-use Gateway credential; the device token is never put in a URL. The SDK refuses authenticated WebSocket connections without an injected factory. React Native can alternatively inject its header-aware WebSocket constructor where the server supports header authentication. Bun can use `new WebSocket(url, {headers})` for a **direct authorized Runtime test**. Browsers and Node's built-in WebSocket use the Gateway ticket flow. Node 18–21 need an injected WebSocket implementation; Node 22+, browsers and React Native can use their native WebSocket.

`fetch` and `socketFactory` are injectable. A socket provides `readyState`, `send`, `close`, and `onopen/onmessage/onerror/onclose`. `token` can be a string or an async getter, so renewed credentials are read per request/connection. Socket factories receive `{url, sessionId, headers}`. Never log the headers or token. `requestTimeoutMs` defaults to 30 seconds.

## Text, history and cancellation

```ts
const session = await client.sessions.create({title: '旅行准备'});
const stream = await client.connect(session.session_id, {
  afterSequence: savedCursor,
  onEvent(event, {replayed}) { updateEventState(event, replayed); },
  onOutput(output) {
    if (!output.replayed) updateFormalOutput(output);
  },
});
const run = await client.runs.submit(session.session_id, {
  client_message_id: crypto.randomUUID(), // preserve this ID when reconciling
  text: '你好',
});
const history = await client.sessions.history(session.session_id);
await client.runs.cancel(run.run_id);
stream.close(); // disconnecting does not stop a background Activity
```

History messages use `message_id`, `session_id`, `run_id`, `role`, `content_parts`, and `created_at`. Do not assume a top-level `text` field. Content parts are `{type:'text',text}` or `{type:'image',media_type,payload_ref,...}`. HTTP and WS payloads retain server snake_case identifiers without conversion.

## API reference

| Group | Methods and server contract |
|---|---|
| Sessions | `list()`, `create({title?})`, `get(id)` including Runs, `history(id)`, `events(id, afterSequence?)`, `workingState(id)`, `update(id,{title?,group_id?})`, `delete(id)`; `/api/v1/sessions` |
| Runs | `submit(sessionId, RunSubmit)`, `get(runId)`, `cancel(runId)` → `{cancelled,run}`, `events(runId, afterSequence?)` |
| Activities | `client.activities.get(activityId)`; lifecycle operations use the session stream below |
| Experience catalog | `catalog(query?)`, `installed()`; `/api/v1/platform/catalog?kind=experience`, `/api/v1/platform/library`; installed filters for actual installed Experiences, including disabled ones |
| Experience installation | `install(productId, enabled=true)`, `setEnabled(productId, enabled)`, `checkUpdate(productId)`, `uninstall(productId)`; original Marketplace policy and approvals remain in force |
| Experience configuration | `config(productId)` returns the actual immutable launch contract; there is no invented configuration write endpoint |
| Phone delegation | `experiences.delegation()`, `setDelegation(productId,{digest,enabled,authorization_source:'phone'})`; explicit UI action only, old explicit-only packages remain unsupported |
| Operation reconciliation | `experiences.operation(requestId)` queries the Glass delegation operation endpoint; this is not a general query for all Activity starts |
| Providers | `providers.list()` reads available public profiles |
| MCP input | `approvals.mcpInputs()`, `approvals.respondMcpInput(requestId,responses)`; distinct from tool approval decisions |
| Capabilities | `capabilities({refresh?})`, `requireCapability(name)` |

`RunSubmit` requires `client_message_id` and `text`. It optionally accepts `content_parts`, `allowed_tool_ids`, `skill_names`, `budget`, and `provider_profile_id`. Empty `allowed_tool_ids: []` and `skill_names: []` are preserved exactly; the SDK does not broaden tool access.

| Session stream | Input and confirmation |
|---|---|
| `resume(afterSequence?)` | Sends `stream.resume` then collects all three snapshot replies as a replay barrier; returns `RuntimeSnapshot` |
| `snapshot()` | Returns `{permission_mode,approvals,activity,source}` from the public stream |
| `putImage({client_payload_id,image,media_type,media_time_ms?})` | `payload.image.put`, preserving the top-level client upload ID; returns Runtime payload ref/digest/expiry |
| `startActivity(ActivityStart)` | `agent.activity.start`, returns `{type,activity,source}`; optional `request_id` requires advertised idempotency support |
| `messageActivity({activity_id,client_message_id,text,skill_names?})` | `agent.activity.message`, correlates acceptance by both IDs |
| `reattachActivity({activity_id,source_id?,generation?,monotonic_origin_ms,media_origin_ms})` | `agent.activity.reattach`; **glass_live requires current source_id and generation**, use the returned generation afterward |
| `putVisual(VisualPut)` | `source.visual.put`; exact sequence, generation, timestamps and image data URL |
| `putAudio(AudioPut)` | `source.audio.put`; PCM16 Base64, sample rate/channels, media interval and monotonic capture timestamp |
| `endSource(activityId,{source_id,generation})` | Glass source ownership fields are required; confirms settlement through a server snapshot |
| `stopActivity(activityId)` | Sends stop, then confirms through a server snapshot; does not treat a successful socket send as successful stop |
| `decideApproval(approvalId,'allow_once'|'reject')` | Explicit existing tool approval decision; never called automatically |
| `close()` | Closes the transport only; `afterSequence` exposes the last delivered cursor |

Experience starts pass the server's launch `instruction`, `observation_policy`, product identity and user context. Choose the real source capabilities in the Host. The SDK does not rewrite frozen observation or notification policy, replace another Experience, install packages implicitly, or grant delegation. Runtime-event Experiences can have null launch observation policy; callers must follow the server's supported launch path rather than invent a media policy. Phone-authorized delegation start itself remains the trusted Gateway MCP interface and is not exported as a normal phone API.

## Images and media

`image` must be a complete data URL such as `data:image/png;base64,...`, not bare Base64. After `putImage`, submit an image content part containing the returned `payload_ref`, `media_type`, and optional `sha256`. Payload upload is not a model invocation. The Runtime validates/owns payload storage, integrity and expiration.

`glass_live` retains the browser source fields: `has_video`, `has_audio`, optional duration, and monotonic/media origins. Sequence, generation and timestamps must come from the actual Host source. On reattachment, use the Runtime's new generation and clock. Await each media acknowledgement to pace capture; the SDK limits its command queue to 32. Server `disposition:'backpressure_dropped'` is returned unchanged and does not mean an observation was delivered. Source settlement does not inherently imply Activity termination.

## Events and formal output

Raw Runtime events have `event_type` and `public_payload`, while control replies have `type`. Do not flatten them into one assumed shape. `onMessage` receives control replies, `onEvent` receives public Runtime events, and `onOutput` receives only recognized formal output. Use `sessions.history` for durable conversation history, not a reconstruction from transport callbacks.

Formal output carries Runtime identity, `phase`, `delivery_kind`, `text`, `sequence`, and `replayed`. Chat uses non-interim `assistant.final`. Agent output uses `assistant.user_output` or `.started/.delta/.completed/.cancelled/.failed`. Tool results, thinking and commentary are excluded. Delta text is `text_delta` on the wire. The same `output_id` joins phases. Missing legacy classification is `unknown`, never guessed as a notification or response.

Connection setup buffers and sorts replay events until the server snapshot barrier arrives, removing duplicate event IDs. `replayed:true` updates UI/state but must not trigger speech. The Host persists playback identities/states and its session cursor; the SDK stores no conversation history or playback database. The Host remains responsible for late output from inactive sessions, speech priority and cancellation. No automatic reconnection or automatic command replay occurs.

## Errors and compatibility

`RuntimeClientError` exposes `code`, `status`, `retryable`, `outcomeUnknown`, and structured `options.detail`. A dropped connection, timeout or server 5xx after a write can leave its effect unknown. Read the session/Run/Activity/approval/operation state before deciding what to do. A stable client message ID or start request ID must be preserved; the SDK never blindly retries side effects.

The legacy WS protocol has no error request ID. The SDK serializes commands; an uncorrelated error or timeout rejects the active command and closes the connection so a late acknowledgement cannot confirm the next command. Queued unsent commands fail closed. Stop/end use snapshots because those legacy commands do not send individual acceptance replies.

`GET /api/v1/capabilities` must advertise `aios2.capabilities/v1`, `d21.v1`, boolean extension flags and a positive `agent_model_slots`. Endpoint 404/405/501 returns `{mode:'compatibility',reason:'capability_endpoint_missing',unsupported:[...]}`. Unknown or malformed contracts return `contract_version_unsupported`. Auth failures and outages remain errors. Compatibility mode supports the original text/history/explicit browser Activity path; Glass extensions throw `UnsupportedCapabilityError`. Feature flags are checked before Glass starts, idempotent starts and delegation. Cached capabilities can be refreshed after server configuration changes.

## Runnable examples

Build the package first, then set `D21_GATEWAY_URL` and `D21_DEVICE_TOKEN` through your shell's secret handling. From `AIOSGlass`:

```sh
bun aios/examples/runtime-client/chat.ts '你好，请用一句话回答。'
bun aios/examples/runtime-client/events.ts <runtime-session-id> [after-sequence]
bun aios/examples/runtime-client/look.ts
bun aios/examples/runtime-client/experience.ts <installed-product-id> <real-host-adapter-module>
```

The text example creates one real session, submits a Run, prints formal output and reads its Runtime history. The event example displays a session stream until SIGINT/SIGTERM, printing its resume cursor. Both use the actual single-use Gateway ticket endpoint. The data and model come from the configured server; neither example fabricates assistant output.

[`look.ts`](../../examples/runtime-client/look.ts) submits ordinary Chat asking for `glasses.look`. The configured model chooses whether to call the public MCP tool, Runtime attaches trusted metadata, and any pending permission stays on the phone. The example never creates `_meta`, calls the trusted delegation endpoint, or auto-approves a tool. A completed Run alone is not proof that a real camera capture occurred.

[`experience.ts`](../../examples/runtime-client/experience.ts) exports `startInstalledExperience` and a CLI entry. The CLI requires a real Host adapter module exporting `source(config)`, `attach(client, accepted)` and idempotent `release()`; hardware permissions, actual clocks, media transport and cleanup belong to that adapter. It does not include a simulated glasses adapter. It reads an installed, enabled media Experience's immutable policy, starts with a stable request ID and confirms stop on SIGINT/SIGTERM. Runtime-event packages and policy changes belong to their supported AIOS UI.

[`data.ts`](../../examples/runtime-client/data.ts) is a **MiniApp UI integration** example, bundled with `@aios/glass/ui`, rather than a Node program or a Runtime-client API. It reuses the contacts app's real `contactsNeed`/schema, waits for Host authorization, validates returned source IDs, opens only result-bound sources and clears UI state on revocation. The app never supplies its own trusted identity or grants scopes. See the [D21 integration guide](../../docs/d21-integration.md) for the complete phone/Host/Gateway boundary and acceptance status.

[`voice.ts`](../../examples/runtime-client/voice.ts) runs inside the **Android Host bundle**, after the ordinary Connector pairing and glasses selection. It binds phone controls to the production `runtimeVoice` and `runtimeWorkbench` singletons. Import it from a Host screen and use its returned methods as button handlers:

```ts
const voice = bindHostVoiceExample(renderVoiceStatus, showError);
// Start button: () => { void voice.start(); }
// Stop button: () => { void voice.stop(); }
// Interrupt playback button: () => voice.interrupt();
// Screen teardown: voice.dispose();
```

Screen teardown removes the UI observer; the explicit Stop button releases voice capture and playback. The Host already handles local wake/ASR, utterance session locks and formal-output playback, including replay suppression. Do not add a second microphone or output-to-speech listener. This is a Host example, not a CLI program or a portable SDK microphone API. With the mobile dependencies installed, typecheck it from `AIOSGlass` using `bun node_modules/typescript/bin/tsc -p aios/examples/runtime-client/tsconfig.voice.json`. Physical validation remains the [phone voice integration](#real-phone-voice-integration) procedure below.

## Real phone voice integration

This portable package transports text, media and formal output. Capture, KWS, ASR, TTS, Bluetooth routing and playback cancellation belong to the Android Host. `NativeRuntimeVoice` in `mobile/src/glass-host/runtime-voice-native.ts` is the production integration with `RuntimeWorkbenchController`; importing the SDK alone does not start a microphone or create a local speech model.

To exercise that implementation, install the D21 Host, pair its Connector and select the actual glasses input. In the phone workbench enable glasses voice, complete the ordinary microphone permission if requested, and wait for the verified glasses route. Say **“你好橙C，十七加二十五等于多少？”**. Check that the selected Runtime session receives the recognized user text and a formal answer before evaluating playback. A follow-up within the continuous window does not need another wake phrase. Use the phone to select a different session or stop voice; neither action implicitly stops an Experience. This is a manual acceptance recipe, not a claim that physical voice acceptance has passed.

The current Host shares one microphone lease with authorized media consumers, locks the utterance's session before ASR completes, and feeds only genuine glasses PCM to recognition. A missing route or continuous Meta video conflict is an explicit failure. During one-shot camera arbitration the Host may pause hearing, abandon the partial utterance and restore the eligible lease after capture. Successful image delivery does not by itself verify that pause/resume path.

For debugging, inspect the Host's voice status and actual selected input, then the Runtime's public Run/events. The Android debug timing ring (`aios_d21_voice_timing.xml`, log tag `AIOS_D21_TIMING`) distinguishes PCM reception, voice detection, interruption, synthesis and the first actual `AudioTrack.write`. A successful software flush/release is not measured acoustic silence. Keep `fullDuplexVerified` false until simultaneous glasses recording/playback, self-echo rejection and barge-in have all been observed.

## Deployment, recovery and rollback

The [Gateway operating guide](../../gateway/README.md) contains process-only Runtime configuration, separate Runtime/MCP credentials, normal MCP registration, phone account login, Mac-to-phone connectivity and fault recovery. The [integration guide](../../docs/d21-integration.md) records which automated, real-model and physical-device paths actually passed.

For a USB development connection, map the Gateway port with the selected device's `adb reverse tcp:4316 tcp:4316`, then use `http://127.0.0.1:4316` on that phone. Recheck the mapping after USB loss or restart. For wireless development use the separately configured protected connection; the default Gateway intentionally listens only on Mac loopback. Do not change the Runtime into a public listener to make the phone reachable.

After a Gateway or Runtime restart, read capabilities again, confirm the configured Glass MCP is ready and restore streams with their saved cursors. A revoked pairing requires a new phone pairing; it does not justify reusing another device's token. Reconcile any in-flight Run/start through its existing server identity before retrying. Reattach a surviving `glass_live` Activity with the current source and generation; never reuse the old generation or replay old PCM.

To roll back this package, first stop new input and explicitly stop the Activities that should end. Close its streams and disable the phone Connector; closing a socket is not confirmation of task cancellation. Pin the previously recorded SDK tarball and restore its compatible Host/Gateway release. Disable only the corresponding D21 extensions during the Runtime owner's controlled restart and verify the returned capability flags. Preserve existing sessions, documents and private state; removing a package does not require deleting Runtime data. See the Gateway guide for stopping its owned process and preserving a recoverable state copy.
