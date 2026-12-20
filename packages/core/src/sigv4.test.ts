import { describe, expect, test } from "bun:test";

import { amzDate, canonicalRequest, signingKeyHex, signRequest, stringToSign } from "./sigv4";

// AWS's documented SigV4 examples: the signing-key derivation example and the
// "get-vanilla" / "post-vanilla" cases of the aws-sig-v4-test-suite.
const creds = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };
const now = new Date("2015-08-30T12:36:00Z");
const scope = { region: "us-east-1", service: "service", now };

describe("SigV4", () => {
  test("signing key derivation (IAM docs example)", async () => {
    expect(await signingKeyHex("wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", "20120215", "us-east-1", "iam")).toBe("f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d");
  });

  test("amz date", () => {
    expect(amzDate(now)).toBe("20150830T123600Z");
  });

  test("get-vanilla: canonical request, string to sign, authorization", async () => {
    const req = { method: "GET", url: "https://example.amazonaws.com/", headers: { Host: "example.amazonaws.com", "X-Amz-Date": "20150830T123600Z" }, body: "" };
    const { canonical, signedHeaders } = await canonicalRequest(req);
    expect(canonical).toBe("GET\n/\n\nhost:example.amazonaws.com\nx-amz-date:20150830T123600Z\n\nhost;x-amz-date\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(signedHeaders).toBe("host;x-amz-date");
    expect(await stringToSign(canonical, scope)).toBe("AWS4-HMAC-SHA256\n20150830T123600Z\n20150830/us-east-1/service/aws4_request\nbb579772317eb040ac9ed261061d46c1f17a8133879d6129b6e1c25292927e63");
    const signed = await signRequest(req, creds, scope);
    expect(signed.Authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
    );
  });

  test("post-vanilla", async () => {
    const signed = await signRequest({ method: "POST", url: "https://example.amazonaws.com/", headers: { Host: "example.amazonaws.com" }, body: "" }, creds, scope);
    expect(signed["X-Amz-Date"]).toBe("20150830T123600Z");
    expect(signed.Authorization).toEndWith("Signature=5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b");
  });

  test("the Host header comes from the URL when not given; session tokens are signed", async () => {
    const signed = await signRequest({ method: "POST", url: "https://api.ecr.eu-west-1.amazonaws.com/", headers: { "Content-Type": "application/x-amz-json-1.1" }, body: "{}" }, { ...creds, sessionToken: "tok" }, { region: "eu-west-1", service: "ecr", now });
    expect(signed["X-Amz-Security-Token"]).toBe("tok");
    expect(signed.Authorization).toContain("SignedHeaders=content-type;host;x-amz-date;x-amz-security-token,");
    expect(signed.Authorization).toContain("Credential=AKIDEXAMPLE/20150830/eu-west-1/ecr/aws4_request");
  });

  test("query strings are sorted and encoded", async () => {
    const { canonical } = await canonicalRequest({ method: "GET", url: "https://example.amazonaws.com/?Param2=value2&Param1=value%201", headers: {}, body: "" });
    expect(canonical.split("\n")[2]).toBe("Param1=value%201&Param2=value2");
  });
});
