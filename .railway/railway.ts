import { bucket, defineRailway, postgres, preserve, project, service, volume } from "railway/iac";

export default defineRailway((ctx) => {
  if (ctx.projectId !== "d25b93f2-bea9-4f05-a6c0-4a045e8b18ac")
    throw new Error("railway.ts must target the Map project.");
  const production = ctx.environmentId === "a77c64bc-8e82-46b7-8634-7b72453ebfd8";
  const region = "us-east4-eqdc4a";
  const database = postgres("DB_MAP", { region });
  database.networking = { privateNetworkEndpoint: "postgres", tcpProxies: { "5432": {} } };
  const data = volume("postgres-volume", {
    region,
    sizeMB: 50000,
    allowOnlineResize: true,
    alerts: { usage: { "80": {}, "95": {}, "100": {} } },
  });
  const map = service("map", {
    source: { repo: "paulshorey/map", branch: production ? "prod" : "main" },
    build: {
      builder: "RAILPACK",
      buildEnvironment: "V3",
      buildCommand: "pnpm --filter ./apps/map build",
      watchPatterns: ["apps/map/**", "lib/db-map/**", "lib/config/**", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "turbo.json"],
    },
    deploy: {
      ...(!production && { preDeployCommand: ["pnpm --filter @lib/db-map db:migrate:deploy"] }),
      startCommand: "pnpm --filter ./apps/map start",
      healthcheckPath: "/api/health",
      healthcheckTimeout: 30,
      multiRegionConfig: { [region]: { numReplicas: 1 } },
    },
    networking: {
      customDomains: {
        [production ? "festival.earth" : "dev.festival.earth"]: { port: 8080 },
        [production ? "festivals.earth" : "dev.festivals.earth"]: { port: 8080 },
      },
    },
    env: { DB_MAP_URL: preserve() },
  });
  return project("Map", {
    resources: [map, database, data, ...(production ? [] : [bucket("Postgres-PITR", { region: "iad" })])],
  });
});
