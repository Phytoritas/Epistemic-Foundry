const OBJECT_FREEZE = Object.freeze;

export const LOCAL_INSTALLED_SERVICE_PROFILE_ID =
  "LOCAL_INSTALLED_SERVICE_PROFILE_V1";
export const LOCAL_INSTALLED_SERVICE_PRINCIPAL_ID =
  "SVC-PLUGIN-ALPHA-LOCAL-STDIO";
export const LOCAL_INSTALLED_SERVICE_PRINCIPAL_TYPE = "service";
export const LOCAL_INSTALLED_SERVICE_CAPABILITIES = OBJECT_FREEZE([
  "evolution.run.execute",
  "evolution.run.qualify",
  "mcp.plan.frame",
  "mcp.plan.parliament",
  "mcp.plan.search",
  "mcp.plan.validation",
  "mcp.read.artifact",
  "mcp.read.atlas",
  "mcp.read.claim",
  "mcp.read.health",
  "mcp.read.map",
  "mcp.read.passport",
  "mcp.read.replay",
  "mcp.read.session",
  "mcp.read.status",
  "mcp.write.classification",
  "mcp.write.corpus",
  "mcp.write.memory",
  "mcp.write.parliament",
  "mcp.write.passport",
  "mcp.write.promotion",
  "mcp.write.search",
  "mcp.write.session",
  "mcp.write.skill",
  "mcp.write.validation",
]);
