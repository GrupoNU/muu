// For measuring what each library adds to the APK: BENCH_WITHOUT=op,expo
const without = (process.env.BENCH_WITHOUT ?? "").split(",");
module.exports = {
  dependencies: without.includes("op") ? { "@op-engineering/op-sqlite": { platforms: { android: null, ios: null } } } : {},
};
