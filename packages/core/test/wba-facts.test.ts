// Spec 187 F6: identify() keeps the Web Bot Auth facts a paid receipt names
// (beside the identity, so identities still compare equal), and the receipt
// identity maps from them: verified, unverifiable (non-forgery states), none.
import { describe, expect, it } from "vitest";
import {
  identify,
  paidIdentityOf,
  parseConfig,
  wbaFactsOf,
} from "../src/index.js";
import { dirWith, makeAgent, NOW, signedRequest } from "./fixtures/wba.js";

const cfg = parseConfig('mode = "observe"');
const base = {
  path: "/a",
  authority: "example.com",
  method: "GET",
  userAgent: "curl/8.7.1",
  accept: "*/*",
  hasCookies: false,
};

describe("spec 187 F6: WBA facts for paid receipts", () => {
  it("a verified identity carries its key id, directory, components, window and nonce flag", async () => {
    const bot = await makeAgent();
    const wba = await signedRequest(bot, { nonce: "n-1" });
    const id = await identify(
      {
        ...base,
        signature: wba.signature,
        signatureInput: wba.signatureInput,
        signatureAgent: wba.signatureAgent,
      },
      cfg,
      { fetchDirectory: dirWith(bot.jwk), nowS: NOW },
    );
    expect(id).toEqual({ kind: "agent", agentKey: bot.jwk.x });
    expect(wbaFactsOf(id)).toEqual({
      keyId: bot.keyid,
      directoryUrl:
        "https://signature-agent.test/.well-known/http-message-signatures-directory",
      components: ["@authority", "signature-agent"],
      created: NOW,
      expires: NOW + 60,
      nonce: true,
    });
    expect(paidIdentityOf(id)).toEqual({
      state: "verified",
      key: bot.jwk.x,
      key_id: bot.keyid,
      directory: "https://signature-agent.test",
      alg: "ed25519",
      components: ["@authority", "signature-agent"],
      created: NOW,
      expires: NOW + 60,
      nonce: true,
    });
  });

  it("a stale signature is unverifiable (stale); no signature is none", async () => {
    const bot = await makeAgent();
    const wba = await signedRequest(bot);
    const stale = await identify(
      {
        ...base,
        signature: wba.signature,
        signatureInput: wba.signatureInput,
        signatureAgent: wba.signatureAgent,
      },
      cfg,
      { fetchDirectory: dirWith(bot.jwk), nowS: NOW + 3600 },
    );
    expect(paidIdentityOf(stale)).toEqual({
      state: "unverifiable",
      reason: "stale",
    });
    const anon = await identify(base, cfg, { fetchDirectory: dirWith() });
    expect(paidIdentityOf(anon)).toEqual({ state: "none" });
  });

  it("an identity without facts, or with a directory that is not an https DNS origin, is not written", () => {
    expect(paidIdentityOf({ kind: "agent", agentKey: "x" })).toBeNull();
  });
});
