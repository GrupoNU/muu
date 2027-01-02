import { readFileSync } from "node:fs";
import { join } from "node:path";

const android = join(__dirname, "..", "..", "modules", "muu-push", "android");
const read = (...path: string[]): string => readFileSync(join(android, ...path), "utf8").replaceAll("\r\n", "\n");
const kotlin = (name: string): string => read("src", "main", "java", "expo", "modules", "muupush", name);

/** What holds the notices closed to the other apps of the phone, and is only words in a file: a change here is one to look at. */
describe("the native half of the notices", () => {
  it("has nothing that another app can reach", () => {
    const manifest = read("src", "main", "AndroidManifest.xml").replaceAll(/<!--.*?-->/gs, "");
    const parts = [...manifest.matchAll(/<(activity|activity-alias|service|receiver|provider)\b[^>]*>/g)].map(([part]) => part);
    expect(parts.map((part) => /android:name="expo\.modules\.muupush\.(\w+)"/.exec(part)?.[1])).toEqual(["ActReceiver", "ActActivity", "OpenActivity", "ActService", "LaterJob", "RenewJob"]);
    for (const part of parts) expect(part).toContain('android:exported="false"');
    // With one, the system would offer it to others by default.
    expect(manifest).not.toContain("intent-filter");
  });

  it("leaves no day nor job behind when the last account goes, without waiting for the app", () => {
    const module = kotlin("MuuPushModule.kt");
    for (const name of ["clear", "eraseSignIn"]) expect(new RegExp(`AsyncFunction\\("${name}"\\)[\\s\\S]*?\\n    }\\n`).exec(module)?.[0]).toContain("settleRenewal()");
    expect(module).toContain("push.renewAt = Renewal.dayLeft(push.renewAt, push.subscriptions.all().isNotEmpty())\n    RenewJob.keep(context, push.renewAt)");
  });

  it("does not look after the subscriptions of a phone that nobody uses", () => {
    const acting = kotlin("Acting.kt");
    expect(acting).toContain("if (!Renewal.isDue(push.renewAt, now) || push.isUnused(now)) return false");
    // What is done from a notice, once it is known that whoever did it can unlock the phone, is using it.
    expect(acting.indexOf("push.usedAt = ")).toBeGreaterThan(acting.indexOf("if (staysLocked(context))"));
  });

  it("gives the system nothing that somebody else can fill in, but the words of an answer", () => {
    const notices = kotlin("Notices.kt");
    const flags = "    val changes = if (!isReply) PendingIntent.FLAG_IMMUTABLE else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0\n    val flags = PendingIntent.FLAG_UPDATE_CURRENT or changes\n";
    expect(notices).toContain(flags);
    const made = notices.split("\n").flatMap((line) => [...line.matchAll(/PendingIntent\.get\w+\((.*?)\)(?= else|$)/g)].map(([call]) => call));
    expect(made).toEqual([
      "PendingIntent.getActivity(context, 0, intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), flags)",
      "PendingIntent.getBroadcast(context, 0, intent, flags)",
      "PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)",
      "PendingIntent.getBroadcast(context, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)",
    ]);
    // Each one names who takes it.
    const intents = notices.split("\n").filter((line) => /(?<!Pending)Intent\((?!place:)/.test(line) && line.includes("val intent"));
    expect(intents.map((line) => line.trim())).toEqual([
      "val intent = Intent(context, if (isActivity) ActActivity::class.java else ActReceiver::class.java)",
      "val intent = Intent(context, OpenActivity::class.java)",
      "val intent = Intent(context, ActReceiver::class.java)",
    ]);
    // And nobody else makes any.
    for (const name of ["Acting.kt", "Arrivals.kt", "MuuPushModule.kt", "Push.kt"]) expect(kotlin(name)).not.toContain("PendingIntent");
  });

  it("asks to unlock the phone for whatever writes, and hides what is private while it is locked", () => {
    const notices = kotlin("Notices.kt");
    expect(notices.match(/NotificationCompat\.Action\.Builder\(/g)).toHaveLength(1);
    expect(notices).toContain(".setAuthenticationRequired(true)");
    expect(kotlin("Acting.kt")).toContain("if (staysLocked(context)) return say(");
    expect(notices).not.toMatch(/VISIBILITY_(PUBLIC|SECRET)/);
    expect(notices.match(/setVisibility\(NotificationCompat\.VISIBILITY_PRIVATE\)/g)).toHaveLength(5);
  });

  it("has a way in for tests only in a build that can be debugged, that no store takes", () => {
    expect(read("src", "door", "java", "expo", "modules", "muupush", "Door.kt")).toContain("    if (context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE == 0) return\n    val waiting");
    expect(read("build.gradle")).toContain("if (hasDoor && !gradle.startParameter.projectProperties.containsKey('muuStoreCheck')) {\n  throw new GradleException(");
    expect(readFileSync(join(__dirname, "..", "..", "tools", "cxx.init.gradle"), "utf8").replaceAll("\r\n", "\n")).toContain('containsKey("muuStoreCheck")) {\n  allprojects { project ->\n    project.plugins.withId("com.android.application") {\n      project.android.buildTypes.release.debuggable true');
  });
});
