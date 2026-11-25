package local.aios.glass.host;

import android.content.*;
import android.content.pm.*;
import android.os.*;
import local.aios.glass.sdk.*;
import org.json.*;
import java.util.*;
import java.util.concurrent.*;
import java.util.function.Consumer;

/** Host-owned enrollment and Binder sessions. No application code runs in this process. */
public final class NativeAppManager {
  private static NativeAppManager instance;
  public static synchronized NativeAppManager shared(Context context) {
    if (instance == null) instance = new NativeAppManager(context.getApplicationContext());
    return instance;
  }
  private final Context context;
  private final SharedPreferences preferences;
  private final HandlerThread thread = new HandlerThread("AIOS-NativeHost");
  private final Handler worker;
  private final Map<String, Session> sessions = new ConcurrentHashMap<>();
  private final Map<String, String> outcomes = new ConcurrentHashMap<>();
  private final Map<String, Session> orphans = new ConcurrentHashMap<>();
  private volatile Consumer<Map<String,Object>> observer;
  // A stuck third-party synchronous connect cannot block lifecycle cleanup indefinitely.
  private final ThreadPoolExecutor connectors = new ThreadPoolExecutor(0, 2, 30, TimeUnit.SECONDS,
    new SynchronousQueue<>(), runnable -> { Thread t = new Thread(runnable, "AIOS-AppConnect"); t.setDaemon(true); return t; });
  private static final Set<String> SCOPES = new HashSet<>(Arrays.asList("DISPLAY", "DEVICE_STATE", "MICROPHONE", "CAMERA", "LOCATION", "READ_NOTIFICATIONS"));
  private static final class App {
    String name, label, service, certificate, version;
    int uid, protocol;
    Set<String> permissions;
  }
  private final class Session {
    final App app; final String id = UUID.randomUUID().toString();
    volatile String state = "connecting";
    volatile IAIOSAppService remote;
    ServiceConnection connection; IBinder.DeathRecipient death;
    boolean recoverAfterCleanup;
    final Set<String> pending = ConcurrentHashMap.newKeySet();
    long window = 0; int requests = 0;
    Session(App app) { this.app = app; }
  }
  private NativeAppManager(Context context) {
    this.context = context; preferences = context.getSharedPreferences("aios-native-apps-v1", Context.MODE_PRIVATE);
    thread.start(); worker = new Handler(thread.getLooper());
  }
  public void initialize(Consumer<Map<String,Object>> sink) {
    observer = sink;
    worker.post(() -> {
      for (Session s : new ArrayList<>(sessions.values())) {
        s.recoverAfterCleanup=true;
        if(s.state.equals("cleaning")) emit(s,"detach",json("reason","ENGINE_RESTARTED").toString());
        else terminate(s, "ENGINE_RESTARTED", false);
      }
      for (Session s : new ArrayList<>(orphans.values())) {
        s.recoverAfterCleanup=true; s.state="cleaning"; sessions.putIfAbsent(s.app.name,s);
        emit(s,"detach",json("reason","ENGINE_RESTARTED").toString());
      }
      orphans.clear();
      // Reconnection starts only after JS has acknowledged all old resource cleanups.
      changed();
    });
  }
  public void recover() {
    worker.post(() -> {
      for (App app : discover()) {
        JSONObject grant = grant(app.name);
        if (grant.optBoolean("enabled") && grant.optBoolean("running")) {
          try { start(app.name); }
          catch (RuntimeException rejected) { outcomes.put(app.name, "RECOVERY_REJECTED"); changed(); }
        }
      }
    });
  }
  public void shutdown() {
    observer = null;
    worker.post(() -> { for (Session s : new ArrayList<>(sessions.values())) terminate(s, "ENGINE_STOPPED", false); });
  }
  private List<App> discover() {
    List<App> found = new ArrayList<>();
    Set<String> seen = new HashSet<>();
    Intent intent = new Intent(AIOSAppService.ACTION);
    for (ResolveInfo info : context.getPackageManager().queryIntentServices(intent, PackageManager.GET_META_DATA)) {
      ServiceInfo service = info.serviceInfo;
      if (!service.exported || !service.enabled || !AIOSAppService.PERMISSION.equals(service.permission)) continue;
      if (!seen.add(service.packageName)) { found.removeIf(a -> a.name.equals(service.packageName)); continue; }
      try {
        App app = new App(); app.name = service.packageName; app.service = service.name;
        app.label = service.loadLabel(context.getPackageManager()).toString();
        app.uid = service.applicationInfo.uid; app.certificate = AIOSIdentity.certificate(context, app.name);
        AIOSIdentity.verify(context, app.uid, app.name, app.certificate);
        PackageInfo pkg = context.getPackageManager().getPackageInfo(app.name, 0);
        app.version = String.valueOf(pkg.getLongVersionCode());
        Bundle meta = service.metaData == null ? Bundle.EMPTY : service.metaData;
        app.protocol = meta.getInt("local.aios.protocol", 0);
        app.permissions = new HashSet<>(Arrays.asList(meta.getString("local.aios.permissions", "").split(",")));
        app.permissions.remove("");
        if (!SCOPES.containsAll(app.permissions)) continue;
        found.add(app);
      } catch (Exception ignored) { /* Unverifiable packages never enter the selectable inventory. */ }
    }
    found.sort(Comparator.comparing(a -> a.name)); return found;
  }
  private App installed(String name) {
    return discover().stream().filter(a -> a.name.equals(name)).findFirst().orElseThrow(() -> new IllegalArgumentException("APP_NOT_INSTALLED"));
  }
  private JSONObject grant(String name) {
    try { return new JSONObject(preferences.getString(name, "{}")); }
    catch (JSONException error) { return new JSONObject(); }
  }
  private void persist(String name, JSONObject value) {
    if (!preferences.edit().putString(name, value.toString()).commit()) throw new IllegalStateException("ENROLLMENT_WRITE_FAILED");
  }
  private static JSONObject json(Object... pairs) {
    JSONObject object = new JSONObject();
    try { for (int i = 0; i < pairs.length; i += 2) object.put((String)pairs[i], pairs[i+1]); }
    catch (JSONException error) { throw new IllegalArgumentException(error); }
    return object;
  }
  private boolean trusted(App app) {
    JSONObject g = grant(app.name);
    return g.optBoolean("enabled") && g.optString("certificate").equals(app.certificate) && g.optString("version").equals(app.version);
  }
  public List<Map<String,Object>> list() {
    List<Map<String,Object>> result = new ArrayList<>();
    for (App app : discover()) {
      JSONObject g = grant(app.name); Session s = sessions.get(app.name);
      Map<String,Object> row = new HashMap<>();
      row.put("packageName", app.name); row.put("label", app.label); row.put("certificate", app.certificate);
      row.put("version", app.version); row.put("uid", app.uid); row.put("protocol", app.protocol);
      row.put("permissions", new ArrayList<>(app.permissions)); row.put("granted", permissions(app.name));
      row.put("enabled", trusted(app)); row.put("state", s == null ? outcomes.getOrDefault(app.name, "stopped") : s.state);
      row.put("sessionId", s == null ? "" : s.id); row.put("pending", s == null ? 0 : s.pending.size()); result.add(row);
    }
    return result;
  }
  /** Only the Host UI calls enrollment; the Binder API cannot enroll itself. */
  public synchronized void enable(String name, String expectedCertificate) {
    App app = installed(name);
    if (!app.certificate.equals(expectedCertificate)) throw new SecurityException("CERTIFICATE_MISMATCH");
    if (app.protocol != AIOSSession.PROTOCOL_VERSION) throw new IllegalArgumentException("PROTOCOL_INCOMPATIBLE");
    JSONObject previous = grant(name);
    boolean same = previous.optString("certificate").equals(app.certificate) && previous.optString("version").equals(app.version);
    JSONObject g = json("certificate", app.certificate, "version", app.version, "enabled", true, "running", false,
      "permissions", same ? previous.optJSONArray("permissions") : new JSONArray());
    persist(name, g); changed();
  }
  public synchronized void setPermission(String name, String permission, boolean allowed) {
    App app = installed(name);
    if (!trusted(app) || !app.permissions.contains(permission)) throw new SecurityException("PERMISSION_NOT_DECLARED");
    JSONObject g = grant(name); Set<String> values = new HashSet<>(permissions(name));
    if (allowed) values.add(permission); else values.remove(permission);
    try { g.put("permissions", new JSONArray(values)); } catch (JSONException impossible) { throw new IllegalStateException(impossible); }
    persist(name, g);
    Session s = sessions.get(name);
    if (s != null) worker.post(() -> {
      if (!current(s)) return;
      emit(s, "permission", json("permission", permission, "allowed", allowed).toString());
      deliver(s.id, json("type", "permission_changed", "permission", permission, "allowed", allowed).toString());
    });
    changed();
  }
  public List<String> permissions(String name) {
    JSONObject g = grant(name); List<String> result = new ArrayList<>();
    if (!g.optBoolean("enabled")) return result;
    JSONArray array = g.optJSONArray("permissions");
    if (array != null) for (int i=0;i<array.length();i++) result.add(array.optString(i));
    return result;
  }
  public synchronized void stop(String name, boolean disable) {
    JSONObject g = grant(name);
    try { g.put("running", false); if (disable) g.put("enabled", false); } catch (JSONException error) { throw new IllegalStateException(error); }
    persist(name, g);
    Session s = sessions.get(name);
    if (s != null) { s.state = "stopping"; worker.post(() -> terminate(s, disable ? "DISABLED" : "STOPPED", true)); }
    else { outcomes.put(name, disable ? "disabled" : "stopped"); changed(); }
  }
  public void start(String name) {
    App app = installed(name);
    if (observer == null) throw new IllegalStateException("ENGINE_NOT_READY");
    if (!trusted(app)) throw new SecurityException("APP_NOT_AUTHORIZED");
    if (app.protocol != AIOSSession.PROTOCOL_VERSION) throw new SecurityException("PROTOCOL_INCOMPATIBLE");
    worker.post(() -> {
      Session existing = sessions.get(name);
      if (existing != null) return; // Includes pending cleanup; never overlap incarnations.
      if (!trusted(app)) return;
      JSONObject g = grant(name);
      try { g.put("running", true); persist(name, g); } catch (JSONException error) { throw new IllegalStateException(error); }
      Session s = new Session(app); sessions.put(name, s);
      s.connection = new ServiceConnection() {
        @Override public void onServiceConnected(ComponentName component, IBinder binder) {
          worker.post(() -> connected(s, binder));
        }
        @Override public void onServiceDisconnected(ComponentName component) { worker.post(() -> terminate(s, "APP_DIED", false)); }
        @Override public void onBindingDied(ComponentName component) { worker.post(() -> terminate(s, "BINDING_DIED", false)); }
        @Override public void onNullBinding(ComponentName component) { worker.post(() -> terminate(s, "BINDING_REJECTED", false)); }
      };
      Intent intent = new Intent(AIOSAppService.ACTION).setComponent(new ComponentName(app.name, app.service));
      try {
        if (!context.bindService(intent, s.connection, Context.BIND_AUTO_CREATE)) terminate(s, "BIND_FAILED", false);
      } catch (Exception error) { terminate(s, "BIND_FAILED", false); }
      worker.postDelayed(() -> { if (current(s) && !s.state.equals("ready")) terminate(s, "CONNECT_TIMEOUT", false); }, s, 12000);
      changed();
    });
  }
  private boolean current(Session s) { return sessions.get(s.app.name) == s && Arrays.asList("connecting","attaching","ready").contains(s.state); }
  private void connected(Session s, IBinder binder) {
    if (!current(s)) return;
    try {
      App now = installed(s.app.name);
      if (!trusted(now) || now.uid != s.app.uid || !now.certificate.equals(s.app.certificate)) throw new SecurityException("IDENTITY_CHANGED");
      s.remote = IAIOSAppService.Stub.asInterface(binder);
      s.death = () -> worker.post(() -> terminate(s, "APP_DIED", false)); binder.linkToDeath(s.death, 0);
      Bundle hello = new Bundle(); hello.putInt("protocol", AIOSSession.PROTOCOL_VERSION); hello.putString("sessionId", s.id);
      hello.putString("hostPackage", context.getPackageName());
      IAIOSHost callback = new IAIOSHost.Stub() {
        @Override public Bundle request(String id, String requestId, String operation, String raw) {
          Bundle result = new Bundle();
          try {
            AIOSIdentity.verify(context, Binder.getCallingUid(), s.app.name, s.app.certificate);
            if (!s.id.equals(id) || !authorized(s, operation, raw)) throw new SecurityException("REQUEST_NOT_AUTHORIZED");
            if (requestId == null || requestId.length() > 80 || requestId.isEmpty()) throw new IllegalArgumentException("INVALID_REQUEST_ID");
            synchronized (s) {
              long now = SystemClock.elapsedRealtime(); if (now-s.window>1000) { s.window=now; s.requests=0; }
              if (++s.requests>40 || s.pending.size()>=32) throw new IllegalStateException("BACKPRESSURE");
              if (!s.pending.add(requestId)) throw new IllegalArgumentException("DUPLICATE_REQUEST");
            }
            JSONObject payload = json("requestId", requestId, "operation", operation, "payload", new JSONObject(raw));
            worker.post(() -> { if (current(s)) emit(s, "request", payload.toString()); });
            // Audio completion belongs to the playback/synthesis lifecycle, just as
            // in the JS SDK. A cold offline voice or long clip can exceed 10 seconds.
            // Pending requests remain bounded and are cleared on session teardown.
            if (!operation.equals("speaker.play") && !operation.equals("speaker.speak")) {
              long timeout = operation.equals("camera.photo") ? 60000 : operation.equals("location.get") || operation.startsWith("speaker.stream.") ? 30000 : 10000;
              worker.postDelayed(() -> {
                if (current(s) && s.pending.contains(requestId)) deliver(s.id, json("type","result","requestId",requestId,"success",false,"error","TIMEOUT").toString());
              }, s, timeout);
            }
            result.putBoolean("accepted", true);
          } catch (Exception error) { result.putBoolean("accepted", false); result.putString("error", error.getMessage()); }
          return result;
        }
      };
      Future<Bundle> handshake = connectors.submit(() -> s.remote.connect(hello, callback));
      Bundle response;
      try { response = handshake.get(3, TimeUnit.SECONDS); }
      finally { handshake.cancel(true); }
      if (!current(s)) return; // A user stop during synchronous connect wins.
      if (response == null || response.getInt("protocol") != AIOSSession.PROTOCOL_VERSION) throw new SecurityException("PROTOCOL_INCOMPATIBLE");
      if (!response.getBoolean("accepted") || !s.app.name.equals(response.getString("packageName"))) throw new SecurityException("HANDSHAKE_REJECTED");
      s.state = "attaching"; emit(s, "attach", json("permissions",new JSONArray(s.app.permissions),"version",s.app.version).toString()); changed();
    } catch (Exception error) { terminate(s, error instanceof SecurityException ? error.getMessage() : "HANDSHAKE_FAILED", false); }
  }
  public boolean authorize(String id, String operation, String raw) {
    Session s = byId(id);
    try { return s != null && authorized(s, operation, raw); } catch (Exception ignored) { return false; }
  }
  private boolean authorized(Session s, String operation, String raw) throws JSONException {
    if (!current(s) || !s.state.equals("ready") || !trusted(installed(s.app.name))) return false;
    if (raw == null || raw.length() > 16384) return false;
    JSONObject p = new JSONObject(raw);
    if (p.has("packageName") && !p.optString("packageName").equals(s.app.name)) return false;
    Set<String> required = new HashSet<>();
    switch (operation) {
      case "presentation.render": case "presentation.submit": required.add("DISPLAY"); break;
      case "presentation.text": if (p.optString("text").length()>2000 || p.optString("text").isEmpty()) return false; required.add("DISPLAY"); break;
      case "settings.get": case "settings.set": case "settings.delete": case "settings.list":
      case "pong": case "presentation.clear":
      case "speaker.play": case "speaker.speak": case "speaker.stop":
      case "speaker.stream.open": case "speaker.stream.write": case "speaker.stream.close": case "speaker.stream.abort":
      case "storage.get": case "storage.set": case "storage.delete": case "storage.list": case "storage.clear":
      case "storage.has": case "storage.getAll": case "storage.setMultiple": case "storage.flush":
      case "blob.create": case "blob.write": case "blob.commit": case "blob.abort": case "blob.import":
      case "blob.get": case "blob.list": case "blob.usage": case "blob.delete": case "blob.clear":
      case "blob.openRead": case "blob.read": case "blob.closeRead": break;
      case "location.get": required.add("LOCATION"); break;
      case "transcription.configure": case "microphone.vad": case "microphone.gate": required.add("MICROPHONE"); break;
      case "camera.photo": case "media.read": case "camera.read": required.add("CAMERA"); break;
      case "media.record": required.add("CAMERA"); required.add("MICROPHONE"); break;
      case "media.stop": case "media.stream.stop": break;
      case "media.stream.start": required.add("CAMERA"); if(p.optBoolean("captureAudio",true))required.add("MICROPHONE"); break;
      case "subscribe":
        JSONArray events=p.optJSONArray("events"); if(events==null || events.length()>16)return false;
        for(int i=0;i<events.length();i++) {
          switch(events.optString(i)) {
            case "device.battery": case "device.connection": case "input.button": case "input.touch": case "input.head": case "input.imu": case "input.action": case "input.focus": required.add("DEVICE_STATE"); break;
            case "microphone.audio": case "microphone.lc3": case "microphone.health": case "microphone.vad": case "transcription": required.add("MICROPHONE"); break;
            case "location": required.add("LOCATION"); break;
            case "notification.posted": case "notification.dismissed": required.add("READ_NOTIFICATIONS"); break;
            default:return false;
          }
        } break;
      default:return false;
    }
    return s.app.permissions.containsAll(required) && permissions(s.app.name).containsAll(required);
  }
  private Session byId(String id) { return sessions.values().stream().filter(s -> s.id.equals(id)).findFirst().orElse(null); }
  public void ready(String id, String stateJson) {
    worker.post(() -> {
      Session s=byId(id); if(s==null || !current(s) || !s.state.equals("attaching"))return;
      s.state="ready"; deliver(id,stateJson); changed();
    });
  }
  private static String eventScope(String event) {
    if (event.startsWith("microphone.") || event.equals("transcription")) return "MICROPHONE";
    if (event.equals("location")) return "LOCATION";
    if (event.startsWith("notification.")) return "READ_NOTIFICATIONS";
    if (event.startsWith("device.") || event.startsWith("input.")) return "DEVICE_STATE";
    return null;
  }
  public void deliver(String id, String raw) {
    worker.post(() -> {
      Session s=byId(id); if(s==null || !current(s) || s.remote==null)return;
      try {
        JSONObject event=new JSONObject(raw);
        if(event.optString("type").equals("event")) {
          String scope = eventScope(event.optString("event"));
          // Consent is checked again at the actual Binder boundary, after queueing.
          if(scope != null && !permissions(s.app.name).contains(scope)) return;
        }
        if(event.optString("type").equals("result") && !s.pending.remove(event.optString("requestId"))) return;
        s.remote.onEvent(id,raw);
      } catch(Exception error) { terminate(s,"APP_DIED",false); }
    });
  }
  public void failed(String id, String reason) { worker.post(() -> { Session s=byId(id);if(s!=null)terminate(s,reason,false); }); }
  private void terminate(Session s, String reason, boolean notify) {
    if(sessions.get(s.app.name)!=s || s.state.equals("cleaning"))return;
    worker.removeCallbacksAndMessages(s);
    s.state="cleaning"; s.pending.clear(); outcomes.put(s.app.name,reason);
    if(s.remote!=null) {
      if(notify) try { s.remote.stop(s.id,reason); } catch(Exception ignored) {}
      if(s.death!=null)try{s.remote.asBinder().unlinkToDeath(s.death,0);}catch(NoSuchElementException ignored){}
    }
    if(s.connection!=null)try { context.unbindService(s.connection); } catch(IllegalArgumentException ignored) {}
    if(observer==null) { orphans.put(s.app.name,s); sessions.remove(s.app.name,s); }
    else emit(s,"detach",json("reason",reason).toString());
    changed();
  }
  /** JS acknowledges only after the shared Engine has drained actual media/resource teardown. */
  public void cleaned(String id, boolean success) {
    worker.post(() -> {
      Session s=byId(id);if(s==null)return;
      if(success) {
        sessions.remove(s.app.name,s);
        if(s.recoverAfterCleanup && grant(s.app.name).optBoolean("running")) try {start(s.app.name);} catch(Exception error){outcomes.put(s.app.name,"RECOVERY_FAILED");}
      } else { s.state="cleanup_failed"; outcomes.put(s.app.name,"CLEANUP_FAILED"); }
      changed();
    });
  }
  private void emit(Session s, String kind, String payload) {
    Consumer<Map<String,Object>> sink=observer;if(sink==null)return;
    Map<String,Object> event=new HashMap<>();event.put("kind",kind);event.put("packageName",s.app.name);event.put("sessionId",s.id);event.put("payload",payload);sink.accept(event);
  }
  private void changed() {
    Consumer<Map<String,Object>> sink=observer;if(sink!=null)sink.accept(Collections.singletonMap("kind","changed"));
  }
}
