import type { Destination } from "@dokploy/server/services/destination";
import { redactRcloneCredentials } from "@dokploy/server/utils/backups/redact";
import {
	buildRcloneRcatCommand,
	getRclonePathAndFlags,
	getS3Credentials,
} from "@dokploy/server/utils/backups/utils";
import { describe, expect, it, vi } from "vitest";

/**
 * Upstream #6211 (encrypted S3 backups) on the fork's rclone crypt pipeline:
 * the whole destination goes through `:crypt:` once encryption is on, the
 * passwords travel as RCLONE_CRYPT_* environment variables (never argv), and
 * a password that is still stored encrypted (enc:v1:, another ENCRYPTION_KEY)
 * is refused instead of becoming the crypt password.
 */

vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<object>()),
	// `rclone obscure <password>`: a recognizable stand-in for the real output.
	execFile: vi.fn(
		(
			_file: string,
			args: string[],
			callback: (
				error: Error | null,
				result: { stdout: string; stderr: string },
			) => void,
		) => callback(null, { stdout: `obscured(${args[1]})\n`, stderr: "" }),
	),
}));

const destination = (overrides: Partial<Destination> = {}) =>
	({
		destinationId: "dest-1",
		organizationId: "org-1",
		name: "dest",
		bucket: "bucket",
		accessKey: "ak",
		secretAccessKey: "sk",
		region: "us-east-1",
		endpoint: "http://s3.local",
		provider: "Minio",
		additionalFlags: [],
		encryptionEnabled: false,
		encryptionKey: null,
		encryptionPassword2: null,
		filenameEncryption: "off",
		directoryNameEncryption: false,
		createdAt: new Date(),
		...overrides,
	}) as Destination;

const KEY = "0123456789abcdef-key";

describe("getRclonePathAndFlags with destination encryption", () => {
	it("writes plain when encryption is off, even with a stored key", async () => {
		const dest = destination({ encryptionKey: KEY });
		await expect(getRclonePathAndFlags(dest, "app/x.sql.gz")).resolves.toEqual(
			{
				flags: getS3Credentials(dest),
				path: ":s3:bucket/app/x.sql.gz",
				envVars: "",
			},
		);
	});

	it("writes through crypt with the passwords in the environment", async () => {
		const result = await getRclonePathAndFlags(
			destination({ encryptionEnabled: true, encryptionKey: KEY }),
			"app/x.sql.gz",
		);
		expect(result.path).toBe(":crypt:app/x.sql.gz");
		expect(result.envVars).toContain("RCLONE_CRYPT_REMOTE=':s3:bucket'");
		expect(result.envVars).toContain(`RCLONE_CRYPT_PASSWORD='obscured(${KEY})'`);
		expect(result.flags.join(" ")).not.toContain(KEY);
	});

	it("refuses a key that could not be decrypted", async () => {
		await expect(
			getRclonePathAndFlags(
				destination({ encryptionEnabled: true, encryptionKey: "enc:v1:AAAA" }),
				"app/x.sql.gz",
			),
		).rejects.toThrow(
			"The destination encryption password could not be decrypted",
		);
	});

	it("refuses a second password that could not be decrypted", async () => {
		await expect(
			getRclonePathAndFlags(
				destination({
					encryptionEnabled: true,
					encryptionKey: KEY,
					encryptionPassword2: "enc:v1:BBBB",
				}),
				"app/x.sql.gz",
			),
		).rejects.toThrow(
			"The destination encryption password could not be decrypted",
		);
	});

	it("keeps plain destinations working with a broken stored key", async () => {
		const result = await getRclonePathAndFlags(
			destination({ encryptionKey: "enc:v1:AAAA" }),
			"app/x.sql.gz",
		);
		expect(result.path).toBe(":s3:bucket/app/x.sql.gz");
		expect(result.envVars).toBe("");
	});
});

describe("redactRcloneCredentials", () => {
	it("redacts the crypt passwords of an encrypted upload", async () => {
		const { flags, path, envVars } = await getRclonePathAndFlags(
			destination({
				encryptionEnabled: true,
				encryptionKey: KEY,
				encryptionPassword2: "second-salt-password",
			}),
			"app/x.sql.gz",
		);
		const redacted = redactRcloneCredentials(
			buildRcloneRcatCommand(flags, path, envVars),
		);
		expect(redacted).not.toContain(KEY);
		expect(redacted).not.toContain("second-salt-password");
		expect(redacted).toContain("RCLONE_CRYPT_PASSWORD='[REDACTED]'");
	});
});
