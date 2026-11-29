import { test, afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { restoreBgciSurveyFacts } from "./bgci-repair.js";
import { callNormalizer, requestPacket } from "./runner.js";
import { buildDeterministicFacts } from "./deterministic.js";
import { evidenceValue } from "./attributes.js";
import { ingestConfig, readLlmConfig } from "../config.js";
import { LlmError } from "../providers/llm.js";
import { providerGuard } from "../provider-guard.js";
import { recordFailure } from "../record-scheduler.js";

const originalFetch = globalThis.fetch,
  originalConfig = { ...ingestConfig.llm },
  originalKey = process.env.FIREWORKS_API_KEY;
const output = {
  record: {
    record_id: "fixture",
    is_poi: true,
    invalid_reason: null,
    entity_kind: "place",
    display_name: "Camp A",
    series_name: null,
    edition_year: null,
    aliases: [],
    description: null,
    venue: null,
    address: null,
    city: null,
    region: null,
    country_code: "US",
    website_candidate_id: null,
    phone_candidate_id: null,
    email_candidate_id: null,
    starts_at: null,
    ends_at: null,
    date_precision: null,
    attributes: [],
    warnings: [],
    evidence: [],
  },
};
const row = {
  id: "fixture",
  active_observation_id: "observation",
} as Parameters<typeof callNormalizer>[1];
let requests: Record<string, unknown>[],
  queries: { sql: string; args: unknown[] }[];
beforeEach(() => {
  // Fixtures repeat identical requests; each test starts with fresh runaway-guard counters.
  providerGuard.reset();
  Object.assign(ingestConfig.llm, readLlmConfig({}));
  process.env.FIREWORKS_API_KEY = "fixture";
  requests = [];
  queries = [];
  globalThis.fetch = async () => {
    throw new Error("Unmocked inference is forbidden");
  };
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  Object.assign(ingestConfig.llm, originalConfig);
  if (originalKey === undefined) delete process.env.FIREWORKS_API_KEY;
  else process.env.FIREWORKS_API_KEY = originalKey;
});
const db = {
  query: async (sql: string, args: unknown[]) => {
    queries.push({ sql, args });
    return { rows: [] };
  },
} as unknown as Pool;
function respond(
  firstContent: string,
  firstReason = "stop",
  secondContent = JSON.stringify(output),
) {
  globalThis.fetch = async (_url, options) => {
    requests.push(JSON.parse(String(options!.body)));
    return Response.json({
      model: ingestConfig.llm.model,
      choices: [
        {
          message: {
            content: requests.length === 1 ? firstContent : secondContent,
          },
          finish_reason: requests.length === 1 ? firstReason : "stop",
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
  };
}
test("normalization repairs malformed JSON once and links separate audit rows", async () => {
  respond('{"record":');
  const answer = await callNormalizer(db, row, "hash", "generic", "v1", {});
  assert.equal(answer.output.record.record_id, "fixture");
  assert.equal(requests.length, 2);
  const inserts = queries.filter((q) =>
    q.sql.includes("INSERT INTO research_normalization_requests"),
  );
  assert.equal(inserts.length, 2);
  assert.equal(inserts[1]!.args[11], inserts[0]!.args[0]);
});
test("normalization retries truncated/empty output once with a bounded larger allowance", async () => {
  for (const [content, finish] of [
    ["{", "length"],
    ["", "stop"],
  ]) {
    requests = [];
    queries = [];
    respond(content!, finish!);
    await callNormalizer(db, row, "hash", "generic", "v1", {});
    assert.equal(requests.length, 2);
    assert.ok(
      Number(requests[1]!.max_tokens) > Number(requests[0]!.max_tokens),
    );
  }
});
test("failed normalization repair cannot trigger a third request", async () => {
  respond('{"record":', "stop", "bad again");
  await assert.rejects(
    callNormalizer(db, row, "hash", "generic", "v1", {}),
    (error: unknown) => {
      assert.ok(error instanceof LlmError);
      assert.equal(recordFailure(error), true);
      return true;
    },
  );
  assert.equal(requests.length, 2);
});
test("a second schema-invalid normalization is quarantinable validation failure", async () => {
  const invalid = (changes: Record<string, unknown>) =>
    JSON.stringify({ record: { ...output.record, ...changes } });
  respond(
    invalid({ entity_kind: "made_up" }),
    "stop",
    invalid({ attributes: [{ key: "", value: true }] }),
  );
  await assert.rejects(
    callNormalizer(db, row, "hash", "generic", "v1", {}),
    (error: unknown) => {
      assert.ok(error instanceof LlmError);
      assert.equal(error.retryable, false);
      assert.equal(error.status, undefined);
      assert.match(error.message, /attributes must contain keys/);
      assert.equal(recordFailure(error), true);
      return true;
    },
  );
  assert.equal(requests.length, 2);
});
test("provider and audit failures during normalization repair are not quarantined", async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 1)
      return Response.json({
        model: ingestConfig.llm.model,
        choices: [
          { message: { content: '{"record":' }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
    return Response.json(
      { error: { message: "Unauthorized" } },
      { status: 401 },
    );
  };
  await assert.rejects(
    callNormalizer(db, row, "hash", "generic", "v1", {}),
    (error: unknown) => {
      assert.ok(error instanceof LlmError);
      assert.match(error.message, /Unauthorized/);
      assert.equal(recordFailure(error), false);
      return true;
    },
  );
  assert.equal(calls, 2);
  respond('{"record":', "stop", JSON.stringify(output));
  let updates = 0;
  const broken = {
    query: async (sql: string, args: unknown[]) => {
      if (
        sql.includes("UPDATE research_normalization_requests") &&
        ++updates === 2
      )
        throw new Error("audit database failed");
      return db.query(sql, args);
    },
  } as unknown as Pool;
  await assert.rejects(
    callNormalizer(broken, row, "hash", "generic", "v1", {}),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "audit database failed");
      assert.equal(recordFailure(error), false);
      return true;
    },
  );
  assert.equal(requests.length, 2);
});
test("normalization repair retains a working JSON-object fallback and remains bounded", async () => {
  for (const [content, finish] of [
    ["{", "length"],
    ["", "stop"],
    ["bad", "stop"],
  ]) {
    for (const repairContent of [JSON.stringify(output), "bad repair"]) {
      requests = [];
      queries = [];
      globalThis.fetch = async (_url, options) => {
        requests.push(JSON.parse(String(options!.body)));
        if (requests.length === 1)
          return Response.json(
            { error: { message: "json_schema response_format not supported" } },
            { status: 400 },
          );
        return Response.json({
          model: ingestConfig.llm.model,
          choices: [
            {
              message: {
                content: requests.length === 2 ? content : repairContent,
              },
              finish_reason: requests.length === 2 ? finish : "stop",
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        });
      };
      const answer = callNormalizer(db, row, "hash", "generic", "v1", {});
      if (repairContent === "bad repair") {
        await assert.rejects(answer, (error: unknown) => {
          assert.ok(error instanceof LlmError);
          assert.equal(recordFailure(error), true);
          return true;
        });
      } else assert.equal((await answer).output.record.record_id, "fixture");
      assert.equal(
        requests.length,
        3,
        "one capability fallback plus one output repair",
      );
      assert.deepEqual(
        requests.slice(1).map((request) => request.response_format),
        [{ type: "json_object" }, { type: "json_object" }],
      );
      const inserts = queries.filter((q) =>
        q.sql.includes("INSERT INTO research_normalization_requests"),
      );
      assert.equal(inserts.length, 3);
      assert.equal(inserts[2]!.args[11], inserts[1]!.args[0]);
      assert.deepEqual(
        JSON.parse(String(inserts[2]!.args[10])).response_format,
        {
          type: "json_object",
        },
      );
    }
  }
});
test("normalization does not spend another request on authentication or database audit failures", async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return Response.json(
      { error: { message: "Unauthorized" } },
      { status: 401 },
    );
  };
  await assert.rejects(
    callNormalizer(db, row, "hash", "generic", "v1", {}),
    /Unauthorized/,
  );
  assert.equal(calls, 1);
  respond(JSON.stringify(output));
  const broken = {
    query: async (sql: string, args: unknown[]) => {
      if (sql.includes("UPDATE research_normalization_requests"))
        throw new Error("audit database failed");
      return db.query(sql, args);
    },
  } as unknown as Pool;
  await assert.rejects(
    callNormalizer(broken, row, "hash", "generic", "v1", {}),
    /audit database failed/,
  );
  assert.equal(requests.length, 1);
});

const gardenRow = { ...row, source_slug: "bgci" };
const gardenPacket = {
  source: { slug: "bgci", profile: "garden" },
  ingest_category: "botanical_garden",
  captured: {
    name: "Camp A",
    phone: null,
    attributes: { open_to_public: false },
  },
  raw: {
    id: 1,
    attributes: {
      visitors_annual: { value: 0, attribute: { units: "people" } },
      policy_exists: { value: ["Accessibility"] },
      collection_access: { value: ["By appointment"] },
    },
  },
};

test("BGCI length repair retains selected survey paths, captured facts and a linked request", async () => {
  const evidence = [
    { field: "display_name", paths: ["$.captured.name", '$["captured"].name'] },
    {
      field: "attributes.visitors_annual",
      paths: ["$.raw.attributes.visitors_annual.value"],
    },
    {
      field: "attributes.policy_topic",
      paths: ["$.raw.attributes.policy_exists.value[0]"],
    },
    {
      field: "attributes.open_to_public",
      paths: ["$.captured.attributes.open_to_public"],
    },
    {
      field: "phone",
      paths: ["$.captured.phone"],
    },
  ];
  respond(
    "partial answer",
    "length",
    JSON.stringify({ record: { ...output.record, evidence } }),
  );
  const result = await callNormalizer(
    db,
    gardenRow,
    "hash",
    "garden",
    "garden-v1",
    gardenPacket,
  );
  assert.equal(result.compactBgciRepair, true);
  assert.deepEqual(result.output.record.evidence, [
    { field: "display_name", paths: ["$.captured.name", "$.captured.name"] },
    ...evidence.slice(1),
  ]);
  const success = queries.find(
    ({ sql, args }) => sql.includes("response_json") && args[2] === "succeeded",
  );
  assert.deepEqual(
    JSON.parse(String(success?.args[3])).record.evidence,
    evidence,
  );
  const [first, second] = requests.map(
    (request) => request.messages as { role: string; content: string }[],
  );
  assert.deepEqual(JSON.parse(first!.at(-1)!.content), gardenPacket);
  assert.ok(second![0]!.content.startsWith(first![0]!.content));
  assert.match(second![0]!.content, /allowed_category_slugs/);
  assert.deepEqual(second!.slice(1, -1), first!.slice(1, -1));
  const compact = JSON.parse(second!.at(-1)!.content);
  assert.equal(compact.repair_context_version, "bgci-survey-repair-v2");
  assert.deepEqual(compact.captured, gardenPacket.captured);
  assert.deepEqual(compact.raw.attributes, {
    visitors_annual: gardenPacket.raw.attributes.visitors_annual,
    policy_exists: gardenPacket.raw.attributes.policy_exists,
  });
  const inserts = queries.filter((q) =>
    q.sql.includes("INSERT INTO research_normalization_requests"),
  );
  assert.equal(inserts.length, 2);
  assert.deepEqual(JSON.parse(String(inserts[1]!.args[10])).messages, second);
  assert.equal(inserts[1]!.args[11], inserts[0]!.args[0]);
});

test("production garden packets preserve classification evidence and advertise resolvable candidate paths", async () => {
  for (const { gardenType, resources, isPoi } of [
    {
      gardenType: "Botanic Garden/Arboretum",
      resources: ["Visitor centre", "Guided tours"],
      isPoi: true,
    },
    { gardenType: "Gene/Seed Bank", resources: [], isPoi: false },
  ]) {
    const raw = {
      attributes: {
        organisation_type: { value: [gardenType] },
        education_resources: { value: resources },
        internal_contact: { value: "removed@example.org" },
      },
      email_public: "kept@example.org",
    };
    const captured = {
      name: "Fixture garden",
      description: null,
      website: null,
      source_url: null,
      phone: null,
      email: null,
      address: null,
      city: null,
      region: null,
      country_code: null,
      lat: 50,
      lng: 14,
      attributes: {},
      raw,
      sourceIsPoiHint: null,
    };
    const source = {
      ...gardenRow,
      ...captured,
      source_record_id: "1",
      ingest_category: "botanical_garden",
    };
    const facts = buildDeterministicFacts(captured);
    const packet = requestPacket(source, "garden", facts);
    const paths = [
      "$.ingest_category",
      '$["allowed_category_slugs"][0]',
      "$.raw.attributes.organisation_type.value[0]",
      ...(resources.length
        ? ["$.raw.attributes.education_resources.value[0]"]
        : []),
    ];
    const evidence = [{ field: "is_poi", paths }];
    requests = [];
    respond(
      "{",
      "length",
      JSON.stringify({ record: { ...output.record, is_poi: isPoi, evidence } }),
    );
    const result = await callNormalizer(
      db,
      source,
      "hash",
      "garden",
      "garden-v1",
      packet,
    );
    assert.equal(requests.length, 2);
    assert.equal(result.output.record.is_poi, isPoi);
    assert.deepEqual(result.output.record.evidence[0]?.paths, [
      "$.ingest_category",
      "$.allowed_category_slugs[0]",
      ...paths.slice(2),
    ]);

    const lastUserMessage = (requests[1]!.messages as { content: string }[]).at(
      -1,
    )!;
    const compact = JSON.parse(lastUserMessage.content);
    assert.deepEqual(compact.raw.attributes, {
      organisation_type: raw.attributes.organisation_type,
      education_resources: raw.attributes.education_resources,
    });
    assert.equal(facts.coordinateCandidates.length, 1);
    assert.deepEqual(compact.deterministic.coordinateCandidates, [
      { id: facts.coordinateCandidates[0]!.id, value: { lat: 50, lng: 14 } },
    ]);
    assert.deepEqual(
      [compact.deterministic.lat, compact.deterministic.lng],
      [50, 14],
    );
    assert.equal(facts.emailCandidates.length, 2);
    assert.deepEqual(compact.deterministic.emailCandidates, [
      { id: facts.emailCandidates[0]!.id, value: "removed@example.org" },
      facts.emailCandidates[1],
    ]);
    for (const key of [
      "coordinateCandidates",
      "urlCandidates",
      "phoneCandidates",
      "emailCandidates",
    ]) {
      for (const candidate of compact.deterministic[key]) {
        if (!Object.hasOwn(candidate, "path")) continue;
        assert.notEqual(
          evidenceValue(compact, candidate.path, { enumerableOnly: true }),
          undefined,
        );
      }
    }
  }
});

for (const path of [
  "$.raw.attributes.collection_access.value[0]",
  "$.raw.attributes.policy_exists.value.length",
  '$["raw"].attributes.policy_exists.value["length"]',
  '$["source"].slug',
  "$.ingest_category",
]) {
  test(`BGCI repair rejects missing evidence at ${path} without a third call`, async () => {
    const evidence = [{ field: "attributes.access", paths: [path] }];
    respond(
      "{",
      "length",
      JSON.stringify({ record: { ...output.record, evidence } }),
    );
    await assert.rejects(
      callNormalizer(
        db,
        gardenRow,
        "hash",
        "garden",
        "garden-v1",
        gardenPacket,
      ),
      (error: unknown) => {
        assert.ok(error instanceof LlmError);
        assert.match(error.message, /unresolved evidence path/);
        assert.equal(recordFailure(error), true);
        return true;
      },
    );
    assert.equal(requests.length, 2);
    assert.ok(
      queries.some(
        (q) =>
          q.args.includes("failed") &&
          q.args.some(
            (v) =>
              typeof v === "string" && v.includes("unresolved evidence path"),
          ),
      ),
    );
  });
}

test("ordinary BGCI success, malformed or empty output and other sources keep the full packet", async () => {
  for (const [source, content, finish, count] of [
    ["bgci", JSON.stringify(output), "stop", 1],
    ["bgci", "{", "stop", 2],
    ["bgci", "", "stop", 2],
    ["other", "{", "length", 2],
  ] as const) {
    requests = [];
    respond(content, finish);
    await callNormalizer(
      db,
      { ...row, source_slug: source },
      "hash",
      "garden",
      "garden-v1",
      gardenPacket,
    );
    assert.equal(requests.length, count);
    for (const request of requests) {
      const messages = request.messages as { content: string }[];
      assert.ok(
        messages.some((m) => m.content === JSON.stringify(gardenPacket)),
      );
    }
  }
});

test("selected BGCI survey facts keep their source paths, zero counts and captured precedence", () => {
  const resolved = {
    attributes: { visitors_annual: 19 },
    fieldEvidence: {
      "attributes.visitors_annual": ["$.captured.attributes.visitors_annual"],
    },
    warnings: [],
  };
  const raw = {
    attributes: {
      total_area_hectares: { value: 0.25 },
      staff_total: { value: 0 },
      visitors_annual: { value: 55 },
      policy_exists: { value: ["Research", "Accessibility"] },
    },
  };
  restoreBgciSurveyFacts(raw, { visitors_annual: 19 }, resolved);
  assert.deepEqual(resolved.attributes, {
    visitors_annual: 19,
    total_area_hectares: 0.25,
    staff_total: 0,
    accessibility_policy_topic: "Accessibility",
  });
  assert.deepEqual(resolved.fieldEvidence, {
    "attributes.visitors_annual": ["$.captured.attributes.visitors_annual"],
    "attributes.total_area_hectares": [
      "$.raw.attributes.total_area_hectares.value",
    ],
    "attributes.staff_total": ["$.raw.attributes.staff_total.value"],
    "attributes.accessibility_policy_topic": [
      "$.raw.attributes.policy_exists.value[1]",
    ],
  });
});
