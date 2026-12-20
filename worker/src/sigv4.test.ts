import { describe, expect, it } from "vitest";
import { encodeS3Path, presignS3Url } from "./sigv4";

// AWS's published "Authenticating Requests: Using Query Parameters" worked
// example (S3 API reference, sigv4-query-string-auth). The access key pair
// below is AWS's documented example credential, not a real secret; the
// expected signature is the one AWS publishes for exactly these inputs.
const AWS_EXAMPLE = {
  method: "GET",
  host: "examplebucket.s3.amazonaws.com",
  path: "/test.txt",
  region: "us-east-1",
  accessKeyId: "AKIAIOSFODNN7EXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
  now: new Date("2013-05-24T00:00:00Z"),
  expiresSeconds: 86400,
};
const AWS_EXAMPLE_SIGNATURE =
  "aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404";

describe("presignS3Url", () => {
  it("reproduces AWS's published SigV4 query-string example signature", async () => {
    const url = new URL(await presignS3Url(AWS_EXAMPLE));
    expect(url.searchParams.get("X-Amz-Signature")).toBe(AWS_EXAMPLE_SIGNATURE);
    expect(url.searchParams.get("X-Amz-Credential")).toBe(
      "AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request",
    );
    expect(url.searchParams.get("X-Amz-Date")).toBe("20130524T000000Z");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("86400");
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(url.origin).toBe("https://examplebucket.s3.amazonaws.com");
    expect(url.pathname).toBe("/test.txt");
  });

  it("binds extra signed headers into the signature, sorted and lowercased", async () => {
    const base = { ...AWS_EXAMPLE, method: "PUT" };
    const withHeaders = new URL(
      await presignS3Url({
        ...base,
        signedHeaders: { "Content-Type": "audio/wav", "Content-Length": "1024" },
      }),
    );
    const otherType = new URL(
      await presignS3Url({
        ...base,
        signedHeaders: { "Content-Type": "audio/mpeg", "Content-Length": "1024" },
      }),
    );
    expect(withHeaders.searchParams.get("X-Amz-SignedHeaders")).toBe(
      "content-length;content-type;host",
    );
    // Changing a signed header value must change the signature, which is what
    // makes R2 reject an upload whose type/length differs from what we signed.
    expect(withHeaders.searchParams.get("X-Amz-Signature")).not.toBe(
      otherType.searchParams.get("X-Amz-Signature"),
    );
  });

  it("produces a different signature for a different method on the same object", async () => {
    const get = new URL(await presignS3Url(AWS_EXAMPLE));
    const put = new URL(await presignS3Url({ ...AWS_EXAMPLE, method: "PUT" }));
    expect(put.searchParams.get("X-Amz-Signature")).not.toBe(
      get.searchParams.get("X-Amz-Signature"),
    );
  });

  it("rejects an expiry outside SigV4's 1 second to 7 day window", async () => {
    await expect(presignS3Url({ ...AWS_EXAMPLE, expiresSeconds: 0 })).rejects.toThrow(
      /expiresSeconds/,
    );
    await expect(
      presignS3Url({ ...AWS_EXAMPLE, expiresSeconds: 7 * 24 * 60 * 60 + 1 }),
    ).rejects.toThrow(/expiresSeconds/);
  });
});

describe("encodeS3Path", () => {
  it("percent-encodes each segment per RFC 3986 but keeps the slashes", () => {
    expect(encodeS3Path("/bucket/feedback/a b/(take 1)!*'.wav")).toBe(
      "/bucket/feedback/a%20b/%28take%201%29%21%2A%27.wav",
    );
  });

  it("leaves unreserved characters untouched", () => {
    expect(encodeS3Path("/b/A-z_0.9~x")).toBe("/b/A-z_0.9~x");
  });
});
