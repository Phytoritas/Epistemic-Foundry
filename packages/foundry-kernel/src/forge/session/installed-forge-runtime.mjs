import {
  ARTIFACT_STORE_MODE,
  openContentAddressedArtifactStore,
  openContentAddressedArtifactStoreReadOnly,
} from "../../artifacts/content-addressed-artifact-store.mjs";
import {
  createCapabilityAuthority,
  sealCapabilityPolicy,
} from "../../capabilities/capability-authority.mjs";
import { createNoeticLedger } from "../../ledger/noetic-ledger.mjs";
import { createEffectCoordinator } from "../../effects/effect-coordinator.mjs";
import {
  SQLITE_STORE_MODE,
  openSQLiteStateStore,
  openSQLiteStateStoreImmutableReadOnly,
  openSQLiteStateStoreReadOnly,
} from "../../state/sqlite/sqlite-state-store.mjs";
import {
  createClassificationCommitter,
  createWorkClassificationWorker,
} from "../classifier/index.mjs";
import {
  createEvolutionRunQualificationReadPort,
  createEvolutionRunQualificationWorker,
  createEvolutionExecutionCheckpointPort,
} from "../../integrations/evolution-promotion/index.mjs";

import {
  OBJECT_FREEZE,
  readDataProperty,
  requirePlainRecord,
} from "./canonical-json.mjs";
import {
  createDurableForgeSessionPort,
  createDurableForgeSessionReadPort,
} from "./durable-forge-session.mjs";
import { createSessionOpenWorker } from "./session-open-worker.mjs";
import { createSessionTransitionWorker } from "./session-transition-worker.mjs";

const OBJECT_HAS_OWN = Object.hasOwn;
const STABLE_CAUSE_CODE_PATTERN = /^[A-Z][A-Z0-9_]*$/u;
const OPEN_ERROR_CODE = "INSTALLED_FORGE_RUNTIME_OPEN_FAILED";
const OPTIONS_ERROR_CODE = "INSTALLED_FORGE_RUNTIME_OPTIONS_INVALID";
const READ_OPTION_KEYS = OBJECT_FREEZE([
  "databasePath",
  "artifactRoot",
  "clock",
  "sqliteOptions",
]);
const SESSION_READ_OPTION_KEYS = OBJECT_FREEZE([
  "databasePath",
  "sqliteOptions",
]);
const STORE_READ_OPTION_KEYS = OBJECT_FREEZE([
  "databasePath",
  "artifactRoot",
  "sqliteOptions",
]);
const FULL_OPTION_KEYS = OBJECT_FREEZE([
  ...READ_OPTION_KEYS,
  "capabilityPolicy",
  "classificationRuntime",
  "evolutionRuntime",
  "openRuntime",
  "transitionRuntime",
]);
const READ_RUNTIME_DEPENDENCIES = new WeakMap();

const stableCauseCode = (candidate, fallback) => {
  const value = candidate?.code;
  return typeof value === "string" && STABLE_CAUSE_CODE_PATTERN.test(value)
    ? value
    : fallback;
};

export class InstalledForgeRuntimeOpenError extends Error {
  constructor(causeCode) {
    super("installed Forge runtime could not be opened");
    this.name = "InstalledForgeRuntimeOpenError";
    this.code = OPEN_ERROR_CODE;
    this.causeCode = typeof causeCode === "string" && STABLE_CAUSE_CODE_PATTERN.test(causeCode)
      ? causeCode
      : "INSTALLED_FORGE_RUNTIME_OPEN_FAILED";
  }
}

const optionError = () => new InstalledForgeRuntimeOpenError(OPTIONS_ERROR_CODE);

const normalizeOptions = (candidate, { allowedKeys, requiredKeys, includeMutation }) => {
  try {
    const value = requirePlainRecord(candidate, "installed Forge runtime options", {
      allowedKeys,
      requiredKeys,
      code: OPTIONS_ERROR_CODE,
    });
    const normalized = {
      databasePath: readDataProperty(value, "databasePath", "options", OPTIONS_ERROR_CODE),
      artifactRoot: readDataProperty(value, "artifactRoot", "options", OPTIONS_ERROR_CODE),
      clock: readDataProperty(value, "clock", "options", OPTIONS_ERROR_CODE),
      sqliteOptions: OBJECT_HAS_OWN(value, "sqliteOptions")
        ? readDataProperty(value, "sqliteOptions", "options", OPTIONS_ERROR_CODE)
        : undefined,
    };
    if (includeMutation) {
      normalized.capabilityPolicy = readDataProperty(
        value,
        "capabilityPolicy",
        "options",
        OPTIONS_ERROR_CODE,
      );
      normalized.classificationRuntime = OBJECT_HAS_OWN(value, "classificationRuntime")
        ? readDataProperty(value, "classificationRuntime", "options", OPTIONS_ERROR_CODE)
        : null;
      normalized.evolutionRuntime = OBJECT_HAS_OWN(value, "evolutionRuntime")
        ? readDataProperty(value, "evolutionRuntime", "options", OPTIONS_ERROR_CODE)
        : null;
      normalized.openRuntime = OBJECT_HAS_OWN(value, "openRuntime")
        ? readDataProperty(value, "openRuntime", "options", OPTIONS_ERROR_CODE)
        : null;
      normalized.transitionRuntime = OBJECT_HAS_OWN(value, "transitionRuntime")
        ? readDataProperty(value, "transitionRuntime", "options", OPTIONS_ERROR_CODE)
        : null;
    }
    return OBJECT_FREEZE(normalized);
  } catch {
    throw optionError();
  }
};

const normalizeReadOptions = (candidate) => normalizeOptions(candidate, {
  allowedKeys: READ_OPTION_KEYS,
  requiredKeys: ["databasePath", "artifactRoot", "clock"],
  includeMutation: false,
});

const normalizeSessionReadOptions = (candidate) => {
  try {
    const value = requirePlainRecord(
      candidate,
      "installed Forge session read runtime options",
      {
        allowedKeys: SESSION_READ_OPTION_KEYS,
        requiredKeys: ["databasePath"],
        code: OPTIONS_ERROR_CODE,
      },
    );
    return OBJECT_FREEZE({
      databasePath: readDataProperty(
        value,
        "databasePath",
        "options",
        OPTIONS_ERROR_CODE,
      ),
      sqliteOptions: OBJECT_HAS_OWN(value, "sqliteOptions")
        ? readDataProperty(value, "sqliteOptions", "options", OPTIONS_ERROR_CODE)
        : undefined,
    });
  } catch {
    throw optionError();
  }
};

const normalizeStoreReadOptions = (candidate) => {
  try {
    const value = requirePlainRecord(
      candidate,
      "installed Forge store read runtime options",
      {
        allowedKeys: STORE_READ_OPTION_KEYS,
        requiredKeys: ["databasePath", "artifactRoot"],
        code: OPTIONS_ERROR_CODE,
      },
    );
    return OBJECT_FREEZE({
      databasePath: readDataProperty(
        value,
        "databasePath",
        "options",
        OPTIONS_ERROR_CODE,
      ),
      artifactRoot: readDataProperty(
        value,
        "artifactRoot",
        "options",
        OPTIONS_ERROR_CODE,
      ),
      sqliteOptions: OBJECT_HAS_OWN(value, "sqliteOptions")
        ? readDataProperty(value, "sqliteOptions", "options", OPTIONS_ERROR_CODE)
        : undefined,
    });
  } catch {
    throw optionError();
  }
};

const normalizeFullOptions = (candidate) => normalizeOptions(candidate, {
  allowedKeys: FULL_OPTION_KEYS,
  requiredKeys: [
    "databasePath",
    "artifactRoot",
    "capabilityPolicy",
    "clock",
  ],
  includeMutation: true,
});

const closeAfterConstructionFailure = (artifactStore, stateStore) => {
  if (artifactStore !== null) {
    try {
      artifactStore.close();
    } catch {
      // The construction error remains authoritative.
    }
  }
  if (stateStore !== null) {
    try {
      stateStore.close();
    } catch {
      // The construction error remains authoritative.
    }
  }
};

const createClose = (artifactStore, stateStore) => {
  let attempted = false;
  let hasCloseError = false;
  let closeError;
  return () => {
    if (attempted) {
      if (hasCloseError) throw closeError;
      return;
    }
    attempted = true;
    try {
      artifactStore.close();
    } catch (error) {
      hasCloseError = true;
      closeError = error;
    }
    try {
      stateStore.close();
    } catch (error) {
      if (!hasCloseError) {
        hasCloseError = true;
        closeError = error;
      }
    }
    if (hasCloseError) throw closeError;
  };
};

const createStateStoreClose = (stateStore) => {
  let attempted = false;
  let closeError;
  return () => {
    if (attempted) {
      if (closeError !== undefined) throw closeError;
      return;
    }
    attempted = true;
    try {
      stateStore.close();
    } catch (error) {
      closeError = error;
      throw error;
    }
  };
};

const openStateStore = (
  databasePath,
  sqliteOptions,
  readOnly = false,
  immutable = false,
) => {
  try {
    if (immutable) {
      return openSQLiteStateStoreImmutableReadOnly(databasePath, sqliteOptions);
    }
    return readOnly
      ? openSQLiteStateStoreReadOnly(databasePath, sqliteOptions)
      : openSQLiteStateStore(databasePath, sqliteOptions);
  } catch (error) {
    throw new InstalledForgeRuntimeOpenError(
      stableCauseCode(error, "SQLITE_OPEN_FAILED"),
    );
  }
};

const openArtifactStore = (artifactRoot) => {
  try {
    return openContentAddressedArtifactStore(artifactRoot);
  } catch (error) {
    throw new InstalledForgeRuntimeOpenError(
      stableCauseCode(error, "ARTIFACT_STORE_OPEN_FAILED"),
    );
  }
};

const openArtifactStoreReadOnly = (artifactRoot) => {
  try {
    return openContentAddressedArtifactStoreReadOnly(artifactRoot);
  } catch (error) {
    throw new InstalledForgeRuntimeOpenError(
      stableCauseCode(error, "ARTIFACT_STORE_OPEN_FAILED"),
    );
  }
};

const createArtifactReadPort = (artifactStore) => OBJECT_FREEZE({
  enumerateReceipts: (...args) => artifactStore.enumerateReceipts(...args),
  readArtifact: (...args) => artifactStore.readArtifact(...args),
  readManifest: (...args) => artifactStore.readManifest(...args),
  readObject: (...args) => artifactStore.readObject(...args),
  readReceipt: (...args) => artifactStore.readReceipt(...args),
  resolveReceipt: (...args) => artifactStore.resolveReceipt(...args),
});

const createDomainArtifactStorePort = (artifactStore) => OBJECT_FREEZE({
  enumerateArtifacts: (...args) => artifactStore.enumerateArtifacts(...args),
  enumerateReceipts: (...args) => artifactStore.enumerateReceipts(...args),
  putArtifact: (...args) => artifactStore.putArtifact(...args),
  putArtifacts: (...args) => artifactStore.putArtifacts(...args),
  readArtifact: (...args) => artifactStore.readArtifact(...args),
  readManifest: (...args) => artifactStore.readManifest(...args),
  readObject: (...args) => artifactStore.readObject(...args),
  readReceipt: (...args) => artifactStore.readReceipt(...args),
  resolveReceipt: (...args) => artifactStore.resolveReceipt(...args),
});

const createDomainStatePort = (stateStore) => OBJECT_FREEZE({
  compareAndSwapRevision: (...args) => stateStore.compareAndSwapRevision(...args),
  createRevisionedRecord: (...args) => stateStore.createRevisionedRecord(...args),
  readRevisionedRecord: (...args) => stateStore.readRevisionedRecord(...args),
  transaction: (...args) => stateStore.transaction(...args),
});

const createClassificationReadPort = (classificationPort) => OBJECT_FREEZE({
  readActiveClassification: (...args) => classificationPort.readActiveClassification(...args),
  readClassification: (...args) => classificationPort.readClassification(...args),
  readClassificationReplayProjection: (...args) =>
    classificationPort.readClassificationReplayProjection(...args),
  strictReplay: (...args) => classificationPort.strictReplay(...args),
});

const createSessionReadPort = (sessionPort) => OBJECT_FREEZE({
  readSession: (...args) => sessionPort.readSession(...args),
  readSessionPublicationState: (...args) =>
    sessionPort.readSessionPublicationState(...args),
});

const bindReadRuntimeDependencies = (runtime, dependencies) => {
  READ_RUNTIME_DEPENDENCIES.set(runtime, OBJECT_FREEZE(dependencies));
  return runtime;
};

const resolveReadRuntimeDependencies = (runtime) => {
  const dependencies = READ_RUNTIME_DEPENDENCIES.get(runtime);
  if (dependencies === undefined) {
    throw new InstalledForgeRuntimeOpenError("INSTALLED_FORGE_RUNTIME_DEPENDENCY_BINDING_MISSING");
  }
  return dependencies;
};

const openSessionReadRuntime = (options) => {
  let stateStore = null;
  try {
    stateStore = openStateStore(
      options.databasePath,
      options.sqliteOptions,
      true,
      true,
    );
    if (stateStore.mode !== SQLITE_STORE_MODE.ACTIVE) {
      throw new InstalledForgeRuntimeOpenError(
        stableCauseCode(stateStore.safeModeReason, "SQLITE_STORE_NOT_ACTIVE"),
      );
    }
    return OBJECT_FREEZE({
      sessionPort: createDurableForgeSessionReadPort({ stateStore }),
      close: createStateStoreClose(stateStore),
    });
  } catch (error) {
    if (stateStore !== null) {
      try {
        stateStore.close();
      } catch {
        // The construction error remains authoritative.
      }
    }
    throw error;
  }
};

const openStoreReadRuntime = (options) => {
  let stateStore = null;
  let artifactStore = null;
  try {
    stateStore = openStateStore(
      options.databasePath,
      options.sqliteOptions,
      true,
      true,
    );
    if (stateStore.mode !== SQLITE_STORE_MODE.ACTIVE) {
      throw new InstalledForgeRuntimeOpenError(
        stableCauseCode(stateStore.safeModeReason, "SQLITE_STORE_NOT_ACTIVE"),
      );
    }
    artifactStore = openArtifactStoreReadOnly(options.artifactRoot);
    if (artifactStore.mode !== ARTIFACT_STORE_MODE.ACTIVE) {
      throw new InstalledForgeRuntimeOpenError(
        stableCauseCode(
          artifactStore.safeModeReason,
          "ARTIFACT_STORE_NOT_ACTIVE",
        ),
      );
    }
    return OBJECT_FREEZE({
      artifactStore: createArtifactReadPort(artifactStore),
      sessionPort: createDurableForgeSessionReadPort({ stateStore }),
      close: createClose(artifactStore, stateStore),
    });
  } catch (error) {
    closeAfterConstructionFailure(artifactStore, stateStore);
    throw error;
  }
};

const openReadRuntime = (options) => {
  let stateStore = null;
  let artifactStore = null;
  try {
    stateStore = openStateStore(options.databasePath, options.sqliteOptions);
    if (stateStore.mode !== SQLITE_STORE_MODE.ACTIVE) {
      throw new InstalledForgeRuntimeOpenError(
        stableCauseCode(stateStore.safeModeReason, "SQLITE_STORE_NOT_ACTIVE"),
      );
    }
    artifactStore = openArtifactStore(options.artifactRoot);
    if (artifactStore.mode !== ARTIFACT_STORE_MODE.ACTIVE) {
      throw new InstalledForgeRuntimeOpenError(
        stableCauseCode(
          artifactStore.safeModeReason,
          "ARTIFACT_STORE_NOT_ACTIVE",
        ),
      );
    }
    const ledger = createNoeticLedger({ stateStore, artifactStore });
    const classificationPort = createClassificationCommitter({
      stateStore,
      artifactStore,
      ledger,
      clock: options.clock,
    });
    const sessionPort = createDurableForgeSessionPort({
      stateStore,
      artifactStore,
      ledger,
      classificationPort,
      clock: options.clock,
    });
    const evolutionQualificationPort = createEvolutionRunQualificationReadPort({
      stateStore,
      artifactStore,
    });
    const runtime = OBJECT_FREEZE({
      artifactStore: createArtifactReadPort(artifactStore),
      classificationPort: createClassificationReadPort(classificationPort),
      evolutionQualificationPort,
      sessionPort: createSessionReadPort(sessionPort),
      close: createClose(artifactStore, stateStore),
    });
    return bindReadRuntimeDependencies(runtime, {
      stateStore,
      artifactStore,
      ledger,
      classificationPort,
      sessionPort,
    });
  } catch (error) {
    closeAfterConstructionFailure(artifactStore, stateStore);
    throw error;
  }
};

export const openInstalledForgeReadRuntime = (options) =>
  openReadRuntime(normalizeReadOptions(options));

export const openInstalledForgeEvolutionExecutionRuntime = (options) => {
  const normalized = normalizeReadOptions(options);
  const base = openReadRuntime(normalized);
  try {
    const dependencies = resolveReadRuntimeDependencies(base);
    return OBJECT_FREEZE({
      artifactStore: base.artifactStore,
      classificationPort: base.classificationPort,
      evolutionQualificationPort: base.evolutionQualificationPort,
      evolutionCheckpointPort: createEvolutionExecutionCheckpointPort({
        stateStore: dependencies.stateStore,
        artifactStore: dependencies.artifactStore,
        clock: normalized.clock,
      }),
      evolutionEffectCoordinator: createEffectCoordinator({
        stateStore: dependencies.stateStore,
        artifactStore: dependencies.artifactStore,
        ledger: dependencies.ledger,
      }),
      // D03 validates its whole tree on every read. One replay resolves the
      // same artifacts many times, so the caller is given a bounded way to
      // validate once and reuse that verdict; it cannot reach the store
      // itself, and mutations stay denied for the duration of the scope.
      readArtifactSnapshot: (callback) =>
        dependencies.artifactStore.readSnapshot(callback),
      sessionPort: base.sessionPort,
      close: base.close,
    });
  } catch (error) {
    try {
      base.close();
    } catch {
      // The construction error remains authoritative.
    }
    throw error;
  }
};

export const openInstalledForgeSessionReadRuntime = (options) =>
  openSessionReadRuntime(normalizeSessionReadOptions(options));

export const openInstalledForgeStoreReadRuntime = (options) =>
  openStoreReadRuntime(normalizeStoreReadOptions(options));

export const openInstalledForgeDomainMutationRuntime = (options) => {
  const normalized = normalizeReadOptions(options);
  let stateStore = null;
  let artifactStore = null;
  try {
    stateStore = openStateStore(normalized.databasePath, normalized.sqliteOptions);
    if (stateStore.mode !== SQLITE_STORE_MODE.ACTIVE) {
      throw new InstalledForgeRuntimeOpenError(
        stableCauseCode(stateStore.safeModeReason, "SQLITE_STORE_NOT_ACTIVE"),
      );
    }
    artifactStore = openArtifactStore(normalized.artifactRoot);
    if (artifactStore.mode !== ARTIFACT_STORE_MODE.ACTIVE) {
      throw new InstalledForgeRuntimeOpenError(
        stableCauseCode(
          artifactStore.safeModeReason,
          "ARTIFACT_STORE_NOT_ACTIVE",
        ),
      );
    }
    return OBJECT_FREEZE({
      artifactStore: createDomainArtifactStorePort(artifactStore),
      stateStore: createDomainStatePort(stateStore),
      close: createClose(artifactStore, stateStore),
    });
  } catch (error) {
    closeAfterConstructionFailure(artifactStore, stateStore);
    throw error;
  }
};

export const openInstalledForgeRuntime = (options) => {
  const normalized = normalizeFullOptions(options);
  let base = null;
  try {
    base = openReadRuntime(normalized);
    const dependencies = resolveReadRuntimeDependencies(base);
    const policy = sealCapabilityPolicy(normalized.capabilityPolicy);
    const authority = createCapabilityAuthority({
      stateStore: dependencies.stateStore,
      artifactStore: dependencies.artifactStore,
      ledger: dependencies.ledger,
      policy,
      clock: normalized.clock,
    });
    const classificationWorker = normalized.classificationRuntime === null
      ? null
      : createWorkClassificationWorker({
          stateStore: dependencies.stateStore,
          artifactStore: dependencies.artifactStore,
          ledger: dependencies.ledger,
          authority,
          classification: dependencies.classificationPort,
          clock: normalized.clock,
          runtime: normalized.classificationRuntime,
        });
    const evolutionWorker = normalized.evolutionRuntime === null
      ? null
      : createEvolutionRunQualificationWorker({
          stateStore: dependencies.stateStore,
          artifactStore: dependencies.artifactStore,
          ledger: dependencies.ledger,
          authority,
          clock: normalized.clock,
          runtime: normalized.evolutionRuntime,
        });
    const openWorker = normalized.openRuntime === null
      ? null
      : createSessionOpenWorker({
          stateStore: dependencies.stateStore,
          artifactStore: dependencies.artifactStore,
          ledger: dependencies.ledger,
          authority,
          session: dependencies.sessionPort,
          classification: dependencies.classificationPort,
          clock: normalized.clock,
          runtime: normalized.openRuntime,
        });
    const transitionWorker = normalized.transitionRuntime === null
      ? null
      : createSessionTransitionWorker({
          stateStore: dependencies.stateStore,
          artifactStore: dependencies.artifactStore,
          ledger: dependencies.ledger,
          authority,
          session: dependencies.sessionPort,
          clock: normalized.clock,
          runtime: normalized.transitionRuntime,
        });
    return OBJECT_FREEZE({
      artifactStore: base.artifactStore,
      classificationPort: base.classificationPort,
      classificationWorker,
      evolutionQualificationPort: base.evolutionQualificationPort,
      evolutionWorker,
      sessionPort: base.sessionPort,
      openWorker,
      transitionWorker,
      close: base.close,
    });
  } catch (error) {
    if (base !== null) {
      try {
        base.close();
      } catch {
        // The full-runtime construction error remains authoritative.
      }
    }
    throw error;
  }
};
