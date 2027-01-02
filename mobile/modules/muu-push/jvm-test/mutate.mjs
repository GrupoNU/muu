/**
 * Breaks the rules of the notices one at a time, where something could be read, shown or done
 * that should not, and expects a test to notice each one.
 *
 *   node modules/muu-push/jvm-test/mutate.mjs [--match Incoming]
 *
 * `GRADLE` says how to call Gradle. Default: gradle.
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
const sources = resolve(here, "../android/src/main/java/expo/modules/muupush/core");
const { values } = parseArgs({ options: { match: { type: "string", default: "" } } });

const MUTATIONS = {
  "WebPush.kt": {
    "a point outside of the curve": [" || y.pow(2).mod(p) != right", ""],
    "a record that is not the last": ["plain[end].toInt() != 2", "false"],
    "several records": ["if (sealed.size > record) return null", ""],
    "a key of another size": ["if (head.get().toInt() != POINT) return null", "head.get()"],
    "the secret of another subscription": ["hkdf(keys.auth, shared", "hkdf(ByteArray(16), shared"],
    "something too long": ["..MOST) return null", "..100_000) return null"],
  },
  "Notice.kt": {
    "a name that is not looked at": ["Words.sender(sender?.text(\"name\"), sender?.text(\"email\"))", "sender?.text(\"name\")"],
    "a list that is cut is believed": ["!json.optBoolean(\"muu:liveTruncated\", true)", "true"],
    "a picture that does not say whether it is cut": ["\"muu:liveTruncated\", true", "\"muu:liveTruncated\", false"],
    "an unknown kind is a delivery": ["          else -> null\n", "          else -> account?.let { mail(json, it, seq, false) }\n"],
    "a date that is not in UTC": ["(?:\\.(\\d{1,9}))?Z", "(?:\\.(\\d{1,9}))?.*"],
    "a fraction of a second that is not looked at": ["second * 1_000_000 + micros", "second * 1_000_000"],
  },
  "Words.kt": {
    "text that turns around": ["Character.FORMAT -> code != 0x200C && code != 0x200D", "Character.FORMAT -> false"],
    "lines": ["isGap = out.isNotEmpty()\n        continue", "out.appendCodePoint(code)\n        continue"],
    "text without an end": ["> most) return", "> 100_000) return"],
    "a name that passes for an address": ["(shown.contains('@') && !shown.equals(address, ignoreCase = true))", "false"],
  },
  "Incoming.kt": {
    "an account that is not of the subscription": ["id?.let(one::account)?.let(make)", "(id?.let(one::account) ?: one.accounts.first()).let(make)"],
    "a repetition that is shown": ["if (seq != null && one.seen.has(seq))", "if (false)"],
    "another version": ["if (version == VERSION)", "if (true)"],
    "a picture that is older": ["if (one.seen.isOld(notice.picture))", "if (false)"],
    "silence about what nobody could open": ["if (isVisible) Verdict.Neutral else Verdict.Nothing(\"not for us\")", "Verdict.Nothing(\"not for us\")"],
    "noise for what is silent": ["if (isVisible) Verdict.Neutral else Verdict.Nothing(\"not for us\")", "Verdict.Neutral"],
  },
  "Subscriptions.kt": {
    "one from before all that are remembered": ["(seqs.size >= KEPT && seq < seqs.min())", "false"],
    "the oldest are kept": ["sortedDescending()", "sorted()"],
    "the same picture again": ["picture.at <= (", "picture.at < ("],
    "a key that stays": ["    attempt { seal.forget(id) }\n", ""],
    "a file that stays": ["    attempt { shelf.delete(id) }\n", ""],
    "gone, said without looking": ["id !in seal.names() && id !in shelf.names()", "true"],
    "one that does not open is left": ["if (one == null || one.signIn == signIn)", "if (one != null && one.signIn == signIn)"],
    "tidying what is used": ["if (name !in files)", "if (true)"],
    "another subscription each time that somebody wants": [" && now - madeAt !in 0 until DAY", ""],
    "behind after one": ["MOST_REPEATS = 3", "MOST_REPEATS = 1"],
  },
  "Taking.kt": {
    "an order to erase that is not finished": ["if (isErasing) Verdict.Neutral else ", ""],
    "a failure that leaves nothing on the screen": ["if (!isShown && isVisible) trying(host::neutral)", ""],
    "noise after a silent failure": ["if (!isShown && isVisible)", "if (!isShown)"],
    "one that nobody saw is seen": ["if (isShown || verdict is Verdict.Revoked)", "if (true)"],
    "a session that may be over is forgotten": ["if (isShown || verdict is Verdict.Revoked)", "if (isShown)"],
    "nobody asks the server": ["if (verdict is Verdict.Revoked) trying(host::now)", ""],
    "what was done waits for the app": ["!acts.isEmpty || ", ""],
    "a session that waits to be asked about": ["it.isRevoked || ", ""],
    "a server that counts again": [" || it.isBehind(clock())", ""],
    "it is not counted": ["it.repeats + 1", "it.repeats"],
    "a new one does not end the count": ["if (seq != null) 0 else one.repeats", "one.repeats"],
    "silence while it is behind": ["if (isVisible && now?.isBehind(clock()) == true) host.neutral()", "if (false) host.neutral()"],
    "noise for a repetition": ["isVisible && now?.isBehind(clock()) == true", "isVisible"],
    "noise for what is silent": ["is Verdict.Neutral -> if (isVisible)", "is Verdict.Neutral -> if (true)"],
  },
  "Renewal.kt": {
    "every day is the day": ["renewAt < now", "true"],
    "the day never comes": ["renewAt < now", "false"],
    "somebody comes back for nothing": ["renewAt != NEVER", "true"],
    "nobody comes back": ["renewAt != NEVER", "false"],
    "a phone in a drawer goes on for ever": ["now - usedAt < UNUSED", "true"],
    "nobody uses it": ["now - usedAt < UNUSED", "false"],
    "a clock that was wrong gives years": ["minOf(usedAt, now)", "usedAt"],
    "the day stays when the last one goes": ["if (isAnyLeft) renewAt else NEVER", "renewAt"],
    "0 is a day": ["if (said > 0) said.toLong() else NEVER", "said.toLong()"],
  },
  "Acts.kt": {
    "a second tap is a second act": ["    if (checked(act.id) in shelf.names()) return false\n", "    checked(act.id)\n"],
    "two engines": ["if (owner !== who) return emptyList()", ""],
    "whoever leaves lets others in": ["if (owner === who) owner = null", "owner = null"],
    "in any order": [".sortedBy { it.at }", ""],
    "what is of who left": ["it == null || it == signIn", "false"],
    "a name that is a way": ["checked(act.id) in", "act.id in"],
    "and one that is erased": ["shelf.delete(checked(id))\n\n  @get", "shelf.delete(id)\n\n  @get"],
    "in clear": ["seal.close(KEY, act.toJson().toString().toByteArray())", "act.toJson().toString().toByteArray()"],
  },
};

const work = join(here, "build", "mutants");

/** The tests that fail with these sources. */
function failing(name, folder) {
  const { status, stdout, stderr } = spawnSync(process.env.GRADLE ?? "gradle", ["-p", here, "test", "--console=plain", "-Pkotlin.incremental=false", `-Psources=${folder}`], {
    encoding: "utf8", shell: process.platform === "win32", maxBuffer: 1 << 28,
  });
  const failed = [...stdout.matchAll(/^\w+Test > (.+) FAILED/gm)].map(([, test]) => test);
  if (status !== 0 && failed.length === 0) throw new Error(`${name}: it does not build\n${stdout}\n${stderr}`);
  return failed;
}

// With a test that always fails, everything would seem to be caught.
const before = failing("unchanged", sources);
if (before.length > 0) throw new Error(`It fails with nothing changed: ${before.join(", ")}`);

let survived = 0;
const all = Object.entries(MUTATIONS).flatMap(([source, some]) => Object.entries(some).map(([name, change]) => [source, name, change]));
for (const [source, name, [from, to]] of all.filter(([source, name]) => `${source} ${name}`.includes(values.match))) {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(dirname(work), { recursive: true });
  cpSync(sources, work, { recursive: true });
  const file = join(work, source);
  const text = readFileSync(file, "utf8").replaceAll("\r\n", "\n");
  if (!text.includes(from)) throw new Error(`There is no "${from}" to change any more.`);
  writeFileSync(file, text.replace(from, () => to));
  const failed = failing(name, work);
  if (failed.length === 0) survived += 1;
  console.log(`${failed.length === 0 ? "SURVIVED" : "caught  "} ${name}${failed.map((test) => `\n           ${test}`).join("")}`);
}
process.exit(survived === 0 ? 0 : 1);
