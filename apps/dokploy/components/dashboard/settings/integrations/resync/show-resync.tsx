import { api } from "@/utils/api";
import { ResyncCard } from "./resync-card";

/** Resync card on Settings → Integrations. */
export const ShowResync = () => {
	const { data, isPending } = api.vaultProvider.all.useQuery();
	const connections = data
		?.filter((provider) => provider.providerType === "resync")
		.map((provider) => ({
			vaultProviderId: provider.vaultProviderId,
			name: provider.name,
			credentialExpiresAt: provider.credentialExpiresAt,
			projects: provider.assignments.length,
		}));

	return <ResyncCard connections={connections} isPending={isPending} />;
};
