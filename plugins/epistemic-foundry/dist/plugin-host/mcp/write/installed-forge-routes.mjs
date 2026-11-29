import { mutatingToolDescriptors } from "./catalog-set.mjs";

const CLASSIFICATION_CAPABILITY = "mcp.write.classification";
const SESSION_CAPABILITY = "mcp.write.session";

const requireSingle = (matches, label) => {
  if (matches.length !== 1) {
    throw new Error(`the canonical T02 catalog does not contain exactly one ${label}`);
  }
  return matches[0];
};

const capabilityOf = (descriptor) => descriptor?.annotations?.capability;
const expectedRevisionTypeOf = (descriptor) =>
  descriptor?.inputSchema?.properties?.expected_revision?.type;

const PROFILE_UNAVAILABLE_REASON =
  "the canonical installed Forge mutation route projection is inconsistent";

const safeDescriptorNames = (descriptors) => {
  const names = descriptors
    .map((descriptor) => descriptor?.name)
    .filter((name) => typeof name === "string" && name.length > 0);
  return Object.freeze([...new Set(names)]);
};

const deriveProfile = () => {
  const descriptors = mutatingToolDescriptors();
  const allToolNames = safeDescriptorNames(descriptors);
  try {
    const classification = requireSingle(
      descriptors.filter(
        (descriptor) => capabilityOf(descriptor) === CLASSIFICATION_CAPABILITY,
      ),
      "installed classification route",
    );
    const sessionDescriptors = descriptors.filter(
      (descriptor) => capabilityOf(descriptor) === SESSION_CAPABILITY,
    );
    const open = requireSingle(
      sessionDescriptors.filter(
        (descriptor) => expectedRevisionTypeOf(descriptor) === "null",
      ),
      "installed session OPEN route",
    );
    const transition = requireSingle(
      sessionDescriptors.filter(
        (descriptor) => expectedRevisionTypeOf(descriptor) === "string",
      ),
      "installed session transition route",
    );

    const routeNames = Object.freeze({
      classificationToolName: classification.name,
      openToolName: open.name,
      transitionToolName: transition.name,
    });
    const coreToolNames = Object.freeze(Object.values(routeNames));
    if (
      coreToolNames.some(
        (name) => typeof name !== "string" || name.length === 0,
      ) ||
      new Set(coreToolNames).size !== coreToolNames.length
    ) {
      throw new Error("the canonical installed Forge mutation routes are invalid");
    }

    const coreNameSet = new Set(coreToolNames);
    const domainToolNames = Object.freeze(
      allToolNames.filter((name) => !coreNameSet.has(name)),
    );
    return Object.freeze({
      boundToolNames: allToolNames,
      domainToolNames,
      reason: null,
      routeNames,
      state: "READY",
      unboundToolNames: Object.freeze([]),
    });
  } catch {
    return Object.freeze({
      boundToolNames: Object.freeze([]),
      domainToolNames: Object.freeze([]),
      reason: PROFILE_UNAVAILABLE_REASON,
      routeNames: null,
      state: "UNAVAILABLE",
      unboundToolNames: allToolNames,
    });
  }
};

let cachedProfile = null;
const profile = () => {
  if (cachedProfile === null) cachedProfile = deriveProfile();
  return cachedProfile;
};

/** Derive the closed three-route installed Forge table without tool-name literals. */
export function installedForgeRouteNames() {
  const current = profile();
  if (current.routeNames === null) {
    throw new Error(PROFILE_UNAVAILABLE_REASON);
  }
  return { ...current.routeNames };
}

/** Return the currently executable and explicitly unavailable T02 partitions. */
export function installedForgeMutationProfile() {
  const current = profile();
  return {
    boundToolNames: [...current.boundToolNames],
    domainToolNames: [...current.domainToolNames],
    reason: current.reason,
    state: current.state,
    unboundToolNames: [...current.unboundToolNames],
  };
}
