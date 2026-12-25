// Node's zone would make every date in a test depend on the machine.
process.env.TZ = "America/Argentina/Buenos_Aires";
// What Node has and the engine of the phone does not: with it, a screen that
// closes the app on a phone would pass every test here.
for (const missing of ["ListFormat", "RelativeTimeFormat", "DisplayNames", "DurationFormat", "Segmenter"]) {
  Reflect.deleteProperty(Intl, missing);
}
export {};
