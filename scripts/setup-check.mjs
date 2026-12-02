import { register } from "node:module";
register("./ts-loader.mjs", import.meta.url);
const { serviceReadiness } = await import("../worker/readiness.ts");
const report = serviceReadiness(process.env);
console.log(report.note);
for (const service of report.services)
  console.log(
    `${service.configured ? "CONFIGURED" : "MISSING"} ${service.name}${service.missing.length ? ": " + service.missing.join(", ") : ""}`,
  );
console.log(
  `Stripe: ${report.stripeMode}; payments enabled: ${report.paymentsEnabled}; public launch approved: ${report.launchApproved}`,
);
console.log(
  "Local checks cannot verify deployed D1/R2/Queue bindings. Review /api/admin/readiness on staging.",
);
