import fs from "node:fs";
import path from "node:path";
import { paths } from "@dokploy/server/constants";
import { db } from "@dokploy/server/db";
import {
	type apiCreateCertificate,
	certificates,
} from "@dokploy/server/db/schema";
import { removeDirectoryIfExistsContent } from "@dokploy/server/utils/filesystem/directory";
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { quote } from "shell-quote";
import { stringify } from "yaml";
import type { z } from "zod";
import { encodeBase64 } from "../utils/docker/utils";
import { execAsyncRemote } from "../utils/process/execAsync";
import { writeConfinedFile } from "../utils/traefik/confine";
import {
	getRemoteTraefikReloadCommand,
	reloadTraefikDynamicConfig,
} from "../utils/traefik/reload";

export type Certificate = typeof certificates.$inferSelect;

export const findCertificateById = async (certificateId: string) => {
	const certificate = await db.query.certificates.findFirst({
		where: eq(certificates.certificateId, certificateId),
	});

	if (!certificate) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "Certificate not found",
		});
	}

	return certificate;
};

export const createCertificate = async (
	certificateData: z.infer<typeof apiCreateCertificate>,
	organizationId: string,
) => {
	const certificate = await db
		.insert(certificates)
		.values({
			...certificateData,
			organizationId: organizationId,
		})
		.returning();

	if (!certificate || certificate[0] === undefined) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Failed to create the certificate",
		});
	}

	const cer = certificate[0];

	try {
		await createCertificateFiles(cer);
	} catch (error) {
		// Do not leave a certificate row behind whose files were never written
		// (for example the remote server is offline).
		await db
			.delete(certificates)
			.where(eq(certificates.certificateId, cer.certificateId))
			.catch((cleanupError) => {
				console.error("Failed to roll back certificate", {
					certificateId: cer.certificateId,
					error:
						cleanupError instanceof Error
							? cleanupError.message
							: String(cleanupError),
				});
			});
		throw error;
	}

	return cer;
};

// certificatePath feeds rm -rf and mkdir -p; a tampered row must not escape the certificates dir
const resolveCertificateDir = (certificate: Certificate) => {
	const { CERTIFICATES_PATH } = paths(!!certificate.serverId);
	const base = path.resolve(CERTIFICATES_PATH);
	const certDir = path.resolve(base, certificate.certificatePath);
	if (!certDir.startsWith(`${base}${path.sep}`)) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Invalid certificate path",
		});
	}
	return certDir;
};

export const removeCertificateById = async (certificateId: string) => {
	const certificate = await findCertificateById(certificateId);
	const { DYNAMIC_TRAEFIK_PATH } = paths(!!certificate.serverId);
	const certDir = resolveCertificateDir(certificate);
	const configFile = path.join(
		DYNAMIC_TRAEFIK_PATH,
		`${certificate.certificatePath}.yml`,
	);

	if (certificate.serverId) {
		await execAsyncRemote(
			certificate.serverId,
			`rm -rf ${quote([certDir])} && rm -f ${quote([configFile])} && ${getRemoteTraefikReloadCommand(DYNAMIC_TRAEFIK_PATH)}`,
		);
	} else {
		await removeDirectoryIfExistsContent(certDir);
		if (fs.existsSync(configFile)) {
			fs.rmSync(configFile);
		}
		reloadTraefikDynamicConfig();
	}

	const result = await db
		.delete(certificates)
		.where(eq(certificates.certificateId, certificateId))
		.returning();

	if (!result) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Failed to delete the certificate",
		});
	}

	return result;
};

const createCertificateFiles = async (certificate: Certificate) => {
	const { MAIN_TRAEFIK_PATH, DYNAMIC_TRAEFIK_PATH } = paths(
		!!certificate.serverId,
	);
	const certDir = resolveCertificateDir(certificate);
	const crtPath = path.join(certDir, "chain.crt");
	const keyPath = path.join(certDir, "privkey.key");

	const chainPath = path.join(certDir, "chain.crt");
	const keyPathDocker = path.join(certDir, "privkey.key");
	const traefikConfig = {
		tls: {
			certificates: [
				{
					certFile: chainPath,
					keyFile: keyPathDocker,
				},
			],
		},
	};
	const yamlConfig = stringify(traefikConfig);
	// Traefik's file provider does not watch subdirectories, so the pointer
	// config must live at the top level alongside other dynamic configs.
	const configFile = path.join(
		DYNAMIC_TRAEFIK_PATH,
		`${certificate.certificatePath}.yml`,
	);

	if (certificate.serverId) {
		const certificateData = encodeBase64(certificate.certificateData);
		const privateKey = encodeBase64(certificate.privateKey);
		const { DYNAMIC_TRAEFIK_PATH } = paths(true);
		const command = [
			`mkdir -p ${quote([certDir])}`,
			`echo "${certificateData}" | base64 -d > ${quote([crtPath])}`,
			`echo "${privateKey}" | base64 -d > ${quote([keyPath])}`,
			`echo "${yamlConfig}" > ${quote([configFile])}`,
			getRemoteTraefikReloadCommand(DYNAMIC_TRAEFIK_PATH),
		].join(" && ");

		await execAsyncRemote(certificate.serverId, command);
	} else {
		if (!fs.existsSync(certDir)) {
			fs.mkdirSync(certDir, { recursive: true });
		}

		// Confined to the Traefik directory: a link planted at one of these names
		// must not receive the private key (T-6771).
		for (const [target, content] of [
			[crtPath, certificate.certificateData],
			[keyPath, certificate.privateKey],
			[configFile, yamlConfig],
		] as const) {
			writeConfinedFile({ root: MAIN_TRAEFIK_PATH, target }, content);
		}

		reloadTraefikDynamicConfig();
	}
};

export const updateCertificate = async (
	certificateId: string,
	updates: {
		name?: string;
		certificateData?: string;
		privateKey?: string;
	},
) => {
	const updated = await db
		.update(certificates)
		.set({
			...updates,
		})
		.where(eq(certificates.certificateId, certificateId))
		.returning();

	if (!updated || updated[0] === undefined) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Failed to update the certificate",
		});
	}

	const cert = updated[0];

	// If cert data or private key changed, rewrite files
	if (updates.certificateData || updates.privateKey) {
		await createCertificateFiles(cert);
	}

	return cert;
};
