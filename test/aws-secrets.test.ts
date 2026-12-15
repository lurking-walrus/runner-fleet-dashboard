// infra#49: the Lambda's secrets are decrypted on a cold start and again only when a parameter's
// version changes. The periodic check reads without decryption, which makes no KMS call.
import { describe, expect, it } from "vitest";
import type { GetParametersByPathCommand } from "@aws-sdk/client-ssm";
import { ssmSecretLoader, type SsmLike } from "../src/aws/config";

function fakeSsm(params: Record<string, { value: string; version: number }>) {
  const calls: { decrypt: boolean }[] = [];
  const ssm: SsmLike = {
    async send(command: GetParametersByPathCommand) {
      const decrypt = command.input.WithDecryption === true;
      calls.push({ decrypt });
      return {
        Parameters: Object.entries(params).map(([k, p]) => ({
          Name: `/rfd/${k}`,
          Version: p.version,
          Value: decrypt ? p.value : `encrypted:${k}`,
        })),
      };
    },
  };
  return { ssm, calls, params };
}

describe("ssmSecretLoader", () => {
  it("decrypts once, then only checks versions while nothing changes", async () => {
    let t = 0;
    const f = fakeSsm({ TELEMETRY_TOKEN: { value: "tok", version: 1 }, GH_PAT: { value: "pat", version: 3 }, OTHER: { value: "x", version: 1 } });
    const load = ssmSecretLoader("/rfd", f.ssm, 1000, () => t);

    expect(await load()).toEqual({ TELEMETRY_TOKEN: "tok", GH_PAT: "pat" });
    t = 500;
    await load();
    expect(f.calls).toEqual([{ decrypt: true }]);

    t = 1500;
    expect(await load()).toEqual({ TELEMETRY_TOKEN: "tok", GH_PAT: "pat" });
    t = 3000;
    await load();
    expect(f.calls).toEqual([{ decrypt: true }, { decrypt: false }, { decrypt: false }]);
  });

  it("decrypts again after a rotation, within one check interval", async () => {
    let t = 0;
    const f = fakeSsm({ TELEMETRY_TOKEN: { value: "old", version: 1 } });
    const load = ssmSecretLoader("/rfd", f.ssm, 1000, () => t);
    expect((await load()).TELEMETRY_TOKEN).toBe("old");

    f.params.TELEMETRY_TOKEN = { value: "new", version: 2 };
    t = 999;
    expect((await load()).TELEMETRY_TOKEN).toBe("old");
    t = 1000;
    expect((await load()).TELEMETRY_TOKEN).toBe("new");
    expect(f.calls).toEqual([{ decrypt: true }, { decrypt: false }, { decrypt: true }]);
  });

  it("decrypts again when a secret is added or removed", async () => {
    let t = 0;
    const f = fakeSsm({ TELEMETRY_TOKEN: { value: "tok", version: 1 } });
    const load = ssmSecretLoader("/rfd", f.ssm, 1000, () => t);
    await load();

    f.params.SESSION_SIGNING_KEY = { value: "key", version: 1 };
    t = 1000;
    expect(await load()).toEqual({ TELEMETRY_TOKEN: "tok", SESSION_SIGNING_KEY: "key" });

    delete f.params.SESSION_SIGNING_KEY;
    t = 2000;
    expect(await load()).toEqual({ TELEMETRY_TOKEN: "tok" });
    expect(f.calls.filter((c) => c.decrypt)).toHaveLength(3);
  });
});
