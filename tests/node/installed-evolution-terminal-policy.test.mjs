import assert from "node:assert/strict";
import test from "node:test";

import {
  completedCandidateIsLiteratureGrounded,
} from "../../plugins/epistemic-foundry/dist/installed-forge-runtime.mjs";

const canonicalExperimentCandidate = (evidenceLinks = []) => ({
  candidate_id: "EG-TERMINAL-POLICY",
  evidence_links: evidenceLinks,
  genome: { experiment_genome_id: "EG-TERMINAL-POLICY" },
  component_artifacts: [],
  component_closure: {
    references: [],
    unresolved_logical_ids: [],
  },
});

const passingVector = (evidenceReceiptIds = []) => ({
  candidate_id: "EG-TERMINAL-POLICY",
  evidence_receipt_ids: evidenceReceiptIds,
  hard_gate_failures: [],
  hard_gate_status: "PASS",
});

test("terminal grounding accepts the same source bindings as native Q05", () => {
  assert.equal(
    completedCandidateIsLiteratureGrounded(
      "EG-TERMINAL-POLICY",
      canonicalExperimentCandidate(),
      passingVector(["EVR-SOURCE-BOUND"]),
    ),
    true,
  );
  assert.equal(
    completedCandidateIsLiteratureGrounded(
      "EG-TERMINAL-POLICY",
      canonicalExperimentCandidate(["CLAIM-SOURCE-BOUND"]),
      passingVector(),
    ),
    true,
  );
  assert.equal(
    completedCandidateIsLiteratureGrounded(
      "EG-TERMINAL-POLICY",
      canonicalExperimentCandidate(),
      passingVector(),
    ),
    false,
  );
});
