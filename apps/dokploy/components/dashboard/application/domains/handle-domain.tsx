import { getDomainHostError } from "@dokploy/server/utils/hostname-validation";
import { standardSchemaResolver as zodResolver } from "@hookform/resolvers/standard-schema";
import { DatabaseZap, Dices, RefreshCw, X } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import z from "zod";
import { AlertBlock } from "@/components/shared/alert-block";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/dialog";
import {
	Form,
	FormControl,
	FormDescription,
	FormField,
	FormItem,
	FormLabel,
	FormMessage,
} from "@/components/ui/form";
import { Input, NumberInput } from "@/components/ui/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { useComposeFetchFallback } from "@/hooks/use-compose-fetch-fallback";
import { api } from "@/utils/api";
import {
	DoDomainHostCheck,
	DoDomainSendConnectLinkButton,
	isDoDomainConnectableHost,
	useDoDomainConfigured,
} from "./dodomain-verification";
import { COMPOSE_REDEPLOY_TOAST, ComposeRedeployAlert } from "./redeploy-hint";

export type CacheType = "fetch" | "cache";

export const domain = z
	.object({
		host: z
			.string()
			.min(1, { message: "Add a hostname" })
			.refine((val) => val === val.trim(), {
				message: "Domain name cannot have leading or trailing spaces",
			})
			.transform((val) => val.trim())
			// Wildcard-aware hostname validation ("*.example.com" is valid, the
			// wildcard placement rules reject "bad*.x.com", "*.*.com", etc.).
			.superRefine((val, ctx) => {
				const error = getDomainHostError(val);
				if (error) {
					ctx.addIssue({
						code: z.ZodIssueCode.custom,
						message: error,
					});
				}
			}),
		path: z.string().min(1).optional(),
		internalPath: z.string().optional(),
		stripPath: z.boolean().optional(),
		port: z
			.number()
			.min(1, { message: "Port must be at least 1" })
			.max(65535, { message: "Port must be 65535 or below" })
			.optional(),
		useCustomEntrypoint: z.boolean(),
		customEntrypoint: z.string().optional(),
		https: z.boolean().optional(),
		certificateType: z.enum(["letsencrypt", "none", "custom"]).optional(),
		customCertResolver: z.string().optional(),
		serviceName: z.string().optional(),
		domainType: z.enum(["application", "compose", "preview"]).optional(),
		middlewares: z.array(z.string()).optional(),
		publishToCloudflare: z.boolean().optional(),
		cloudflareId: z.string().optional(),
		cloudflareTunnelMode: z
			.enum(["existing-instance", "shared-managed"])
			.optional(),
		cloudflareTunnelId: z.string().optional(),
	})
	.superRefine((input, ctx) => {
		if (input.https && !input.certificateType) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["certificateType"],
				message: "Required",
			});
		}

		if (input.certificateType === "custom" && !input.customCertResolver) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["customCertResolver"],
				message: "Required",
			});
		}

		if (input.domainType === "compose" && !input.serviceName) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["serviceName"],
				message: "Required",
			});
		}

		// Validate stripPath requires a valid path
		if (input.stripPath && (!input.path || input.path === "/")) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["stripPath"],
				message:
					"Strip path can only be enabled when a path other than '/' is specified",
			});
		}

		// Validate internalPath starts with /
		if (
			input.internalPath &&
			input.internalPath !== "/" &&
			!input.internalPath.startsWith("/")
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["internalPath"],
				message: "Internal path must start with '/'",
			});
		}

		if (input.useCustomEntrypoint && !input.customEntrypoint) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["customEntrypoint"],
				message: "Custom entry point must be specified",
			});
		}

		if (input.publishToCloudflare) {
			if (!input.cloudflareId) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["cloudflareId"],
					message: "Select a Cloudflare integration",
				});
			}
			if (!input.cloudflareTunnelMode) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["cloudflareTunnelMode"],
					message: "Select a tunnel mode",
				});
			}
			if (
				input.cloudflareTunnelMode === "existing-instance" &&
				!input.cloudflareTunnelId
			) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["cloudflareTunnelId"],
					message: "Select an existing tunnel",
				});
			}
		}
	});

type Domain = z.infer<typeof domain>;

interface Props {
	id: string;
	type: "application" | "compose";
	domainId?: string;
	children: React.ReactNode;
}

const extractBaseDomain = (wildcardPattern: string): string => {
	const normalized = wildcardPattern.toLowerCase().trim();
	if (normalized.startsWith("**.")) {
		return normalized.slice(3);
	}
	if (normalized.startsWith("*.")) {
		return normalized.slice(2);
	}
	return normalized;
};

export const AddDomain = ({ id, type, domainId = "", children }: Props) => {
	const [isOpen, setIsOpen] = useState(false);
	const [cacheType, setCacheType] = useState<CacheType>("cache");
	const [isManualInput, setIsManualInput] = useState(false);
	const [subdomain, setSubdomain] = useState("");
	const [selectedBaseDomain, setSelectedBaseDomain] = useState("");

	const utils = api.useUtils();
	const { data, refetch } = api.domain.one.useQuery(
		{
			domainId,
		},
		{
			enabled: isOpen && !!domainId,
		},
	);

	const { data: application } =
		type === "application"
			? api.application.one.useQuery(
					{
						applicationId: id,
					},
					{
						enabled: isOpen && !!id,
					},
				)
			: api.compose.one.useQuery(
					{
						composeId: id,
					},
					{
						enabled: isOpen && !!id,
					},
				);

	const { data: permissions } = api.user.getPermissions.useQuery();
	const canPublishCloudflare = !!permissions?.cloudflare.read;
	const dodomainConfigured = useDoDomainConfigured();
	const { mutateAsync: createConnectSession } =
		api.dodomain.createConnectSession.useMutation();

	/** Toast action after creating a domain: mint a link and copy it. */
	const sendConnectLink = async (newDomainId: string) => {
		await createConnectSession({ domainId: newDomainId })
			.then(async (session) => {
				await navigator.clipboard
					.writeText(session.connectUrl)
					.then(() =>
						toast.success("Connect link copied to clipboard", {
							description: `Send it to the owner of the domain. It expires on ${new Date(session.expiresAt).toLocaleString()}.`,
						}),
					)
					.catch(() =>
						toast.success("Connect link created", {
							description: session.connectUrl,
						}),
					);
				if (type === "application") {
					await utils.domain.byApplicationId.invalidate({ applicationId: id });
				} else {
					await utils.domain.byComposeId.invalidate({ composeId: id });
				}
			})
			.catch((e) => {
				toast.error("Error creating the DoDomain connect link", {
					description: e.message,
				});
			});
	};

	const { mutateAsync, isError, error, isPending } = domainId
		? api.domain.update.useMutation()
		: api.domain.create.useMutation();

	const { mutateAsync: generateDomain, isPending: isLoadingGenerate } =
		api.domain.generateDomain.useMutation();

	// Both `application.one` and `compose.one` load `environment -> project`, so
	// the owning project id is already in hand — thread it through so the
	// generated domain honours the project/organization wildcard base.
	const projectId = application?.environment?.projectId ?? undefined;
	const { data: domainRestriction, isPending: restrictionPending } =
		api.domain.restriction.useQuery(undefined, { enabled: isOpen });

	const { data: canGenerateTraefikMeDomains } =
		api.domain.canGenerateTraefikMeDomains.useQuery(
			{
				serverId: application?.serverId || "",
				projectId,
			},
			{
				enabled: isOpen,
			},
		);

	const { data: wildcardConfig } = api.project.getWildcardDomainConfig.useQuery(
		{ projectId: projectId ?? "" },
		{ enabled: !!projectId && isOpen, retry: false },
	);

	// `server` outranks the organization wildcard, but the resolver only sees
	// the server when a serverId is passed; the config query above is
	// project-only, so a service pinned to a server with its own default domain
	// is reported here rather than through `effectiveBaseDomain`.
	const generatedBaseDomain =
		application?.serverId && application?.server?.defaultDomain
			? application.server.defaultDomain
			: (wildcardConfig?.effectiveBaseDomain ?? null);

	const { data: restrictionConfig } =
		api.settings.getDomainRestrictionConfig.useQuery();

	const isRestrictionEnabled =
		restrictionConfig?.enabled &&
		(restrictionConfig?.allowedWildcards?.length ?? 0) > 0;
	const baseDomains =
		restrictionConfig?.allowedWildcards?.map(extractBaseDomain) ?? [];

	const { data: certificateResolvers } =
		api.domain.certificateResolvers.useQuery(
			{
				serverId: application?.serverId || undefined,
			},
			{
				enabled: isOpen,
			},
		);

	const {
		data: services,
		isFetching: isLoadingServices,
		error: errorServices,
		refetch: refetchServices,
	} = api.compose.loadServices.useQuery(
		{
			composeId: id,
			type: cacheType,
		},
		{
			retry: false,
			refetchOnWindowFocus: false,
			enabled: isOpen && type === "compose" && !!id,
		},
	);
	useComposeFetchFallback(
		cacheType,
		setCacheType,
		errorServices,
		isLoadingServices,
	);

	const form = useForm<Domain>({
		resolver: zodResolver(domain),
		defaultValues: {
			host: "",
			path: undefined,
			internalPath: undefined,
			stripPath: false,
			port: undefined,
			useCustomEntrypoint: false,
			customEntrypoint: undefined,
			https: false,
			certificateType: undefined,
			customCertResolver: undefined,
			serviceName: undefined,
			domainType: type,
			middlewares: [],
			publishToCloudflare: false,
			cloudflareId: undefined,
			cloudflareTunnelMode: undefined,
			cloudflareTunnelId: undefined,
		},
		mode: "onChange",
	});

	const certificateType = form.watch("certificateType");
	const customCertResolver = form.watch("customCertResolver");
	const useCustomEntrypoint = form.watch("useCustomEntrypoint");
	const https = form.watch("https");
	const domainType = form.watch("domainType");
	const host = form.watch("host");
	const isTraefikMeDomain = host?.includes("sslip.io") || false;

	const publishToCloudflare = form.watch("publishToCloudflare");
	const cloudflareId = form.watch("cloudflareId");
	const cloudflareTunnelMode = form.watch("cloudflareTunnelMode");
	const cloudflareTunnelId = form.watch("cloudflareTunnelId");

	const { data: cloudflareIntegrations } = api.cloudflare.all.useQuery(
		undefined,
		{ enabled: canPublishCloudflare },
	);
	const { data: cloudflareTunnels } = api.cloudflare.tunnels.useQuery(
		{ cloudflareId: cloudflareId || "" },
		{
			enabled:
				canPublishCloudflare &&
				!!cloudflareId &&
				cloudflareTunnelMode === "existing-instance",
		},
	);
	// Non-secret booleans every member may read, so we can tell a member their
	// new domain will be auto-protected by org policy (the publish/Access controls
	// below are admin-only and hidden for members).
	const { data: domainProtectionPolicy } =
		api.cloudflare.domainProtectionPolicy.useQuery();

	// Debounce the host so the advisory availability pre-check fires once the
	// user pauses typing, not on every keystroke.
	const [debouncedHost, setDebouncedHost] = useState("");
	useEffect(() => {
		const timer = setTimeout(() => setDebouncedHost(host ?? ""), 500);
		return () => clearTimeout(timer);
	}, [host]);

	const cloudflareCheckEnabled =
		canPublishCloudflare &&
		!!publishToCloudflare &&
		!!cloudflareId &&
		debouncedHost.length > 0 &&
		(cloudflareTunnelMode !== "existing-instance" || !!cloudflareTunnelId);

	const { data: cloudflareAvailability } =
		api.cloudflare.checkDomainAvailability.useQuery(
			{
				cloudflareId: cloudflareId || "",
				host: debouncedHost,
				tunnelId:
					cloudflareTunnelMode === "existing-instance"
						? cloudflareTunnelId || undefined
						: undefined,
			},
			{ enabled: cloudflareCheckEnabled, retry: false },
		);

	// Synthetic value for the certificate provider Select: detected resolvers
	// from traefik.yml are stored as certificateType="custom" +
	// customCertResolver=<name>, but displayed as their own option.
	const certSelectValue =
		certificateType === "custom" &&
		customCertResolver &&
		certificateResolvers?.includes(customCertResolver)
			? `resolver:${customCertResolver}`
			: (certificateType ?? "");

	useEffect(() => {
		if (data) {
			form.reset({
				...data,
				/* Convert null to undefined */
				path: data?.path || undefined,
				internalPath: data?.internalPath || undefined,
				stripPath: data?.stripPath || false,
				port: data?.port || undefined,
				useCustomEntrypoint: !!data.customEntrypoint,
				customEntrypoint: data.customEntrypoint || undefined,
				certificateType: data?.certificateType || undefined,
				customCertResolver: data?.customCertResolver || undefined,
				serviceName: data?.serviceName || undefined,
				domainType: data?.domainType || type,
				middlewares: data?.middlewares || [],
				publishToCloudflare: data?.publishToCloudflare || false,
				cloudflareId: data?.cloudflareId || undefined,
				cloudflareTunnelMode: data?.cloudflareTunnelMode || undefined,
				cloudflareTunnelId: data?.cloudflareTunnelId || undefined,
			});
		}

		if (!domainId) {
			form.reset({
				host: "",
				path: undefined,
				internalPath: undefined,
				stripPath: false,
				port: undefined,
				useCustomEntrypoint: false,
				customEntrypoint: undefined,
				https: false,
				certificateType: undefined,
				customCertResolver: undefined,
				domainType: type,
				middlewares: [],
			});
		}
	}, [form, data, isOpen, domainId]);

	useEffect(() => {
		if (
			isOpen &&
			!domainId &&
			domainRestriction?.requireHttps &&
			!form.getFieldState("https").isDirty
		) {
			form.setValue("https", true);
			form.setValue("certificateType", "letsencrypt");
		}
	}, [form, isOpen, domainId, domainRestriction]);

	// Separate effect for handling custom cert resolver validation
	useEffect(() => {
		if (certificateType === "custom") {
			form.trigger("customCertResolver");
		}
	}, [certificateType, form]);

	// Initialize selected base domain when restriction config loads
	useEffect(() => {
		if (baseDomains.length > 0 && !selectedBaseDomain) {
			setSelectedBaseDomain(baseDomains[0] ?? "");
		}
	}, [baseDomains, selectedBaseDomain]);

	useEffect(() => {
		if (isRestrictionEnabled && selectedBaseDomain) {
			if (subdomain) {
				form.setValue("host", `${subdomain}.${selectedBaseDomain}`);
				form.clearErrors("host");
			} else {
				form.setValue("host", "");
				form.setError("host", { message: "Subdomain is required" });
			}
		}
	}, [subdomain, selectedBaseDomain, isRestrictionEnabled, form]);

	const dictionary = {
		success: domainId ? "Domain Updated" : "Domain Created",
		error: domainId ? "Error updating the domain" : "Error creating the domain",
		submit: domainId ? "Update" : "Create",
		dialogDescription: domainId
			? "In this section you can edit a domain"
			: "In this section you can add domains",
	};

	const onSubmit = async (data: Domain) => {
		await mutateAsync({
			domainId,
			...(data.domainType === "application" && {
				applicationId: id,
			}),
			...(data.domainType === "compose" && {
				composeId: id,
			}),
			...data,
			customEntrypoint: data.useCustomEntrypoint ? data.customEntrypoint : null,
		})
			.then(async (saved) => {
				const createdDomainId =
					!domainId && saved && typeof saved === "object" && "domainId" in saved
						? (saved.domainId as string)
						: null;
				const offerConnectLink =
					!!createdDomainId &&
					dodomainConfigured &&
					isDoDomainConnectableHost(data.host);
				toast.success(dictionary.success, {
					...(data.domainType === "compose"
						? { description: COMPOSE_REDEPLOY_TOAST }
						: {}),
					...(offerConnectLink && createdDomainId
						? {
								duration: 15_000,
								action: {
									label: "Send connect link",
									onClick: () => {
										void sendConnectLink(createdDomainId);
									},
								},
							}
						: {}),
				});

				if (data.domainType === "application") {
					await utils.domain.byApplicationId.invalidate({
						applicationId: id,
					});
					await utils.application.readTraefikConfig.invalidate({
						applicationId: id,
					});
				} else if (data.domainType === "compose") {
					await utils.domain.byComposeId.invalidate({
						composeId: id,
					});
				}

				if (domainId) {
					refetch();
				}
				setIsOpen(false);
			})
			.catch((e) => {
				console.log(e);
				toast.error(dictionary.error);
			});
	};
	return (
		<Dialog open={isOpen} onOpenChange={setIsOpen}>
			<DialogTrigger className="" asChild>
				{children}
			</DialogTrigger>
			<DialogContent className="sm:max-w-2xl">
				<DialogHeader>
					<DialogTitle>Domain</DialogTitle>
					<DialogDescription>{dictionary.dialogDescription}</DialogDescription>
				</DialogHeader>
				{isError && <AlertBlock type="error">{error?.message}</AlertBlock>}

				{type === "compose" && <ComposeRedeployAlert className="mb-4" />}

				<Form {...form}>
					<form
						id="hook-form"
						onSubmit={form.handleSubmit(onSubmit)}
						className="grid w-full gap-8 "
					>
						<div className="flex flex-col gap-4">
							<div className="flex flex-col gap-2">
								<div className="flex flex-row items-end w-full gap-4">
									{domainType === "compose" && (
										<div className="flex flex-col gap-2 w-full">
											{errorServices && (
												<AlertBlock type="warning" className="wrap-anywhere">
													{errorServices?.message}
												</AlertBlock>
											)}
											<FormField
												control={form.control}
												name="serviceName"
												render={({ field }) => (
													<FormItem className="w-full">
														<FormLabel>Service Name</FormLabel>
														<div className="flex gap-2">
															{isManualInput ? (
																<FormControl>
																	<Input
																		placeholder="Enter service name manually"
																		{...field}
																		className="w-full"
																	/>
																</FormControl>
															) : (
																<Select
																	onValueChange={field.onChange}
																	defaultValue={field.value || ""}
																>
																	<FormControl>
																		<SelectTrigger>
																			<SelectValue placeholder="Select a service name" />
																		</SelectTrigger>
																	</FormControl>

																	<SelectContent>
																		{services?.map((service, index) => (
																			<SelectItem
																				value={service}
																				key={`${service}-${index}`}
																			>
																				{service}
																			</SelectItem>
																		))}
																		<SelectItem value="none" disabled>
																			Empty
																		</SelectItem>
																	</SelectContent>
																</Select>
															)}
															{!isManualInput && (
																<>
																	<TooltipProvider delayDuration={0}>
																		<Tooltip>
																			<TooltipTrigger asChild>
																				<Button
																					variant="secondary"
																					type="button"
																					isLoading={isLoadingServices}
																					onClick={() => {
																						if (cacheType === "fetch") {
																							refetchServices();
																						} else {
																							setCacheType("fetch");
																						}
																					}}
																				>
																					<RefreshCw className="size-4 text-muted-foreground" />
																				</Button>
																			</TooltipTrigger>
																			<TooltipContent
																				side="left"
																				sideOffset={5}
																				className="max-w-40"
																			>
																				<p>
																					Fetch: Will clone the repository and
																					load the services
																				</p>
																			</TooltipContent>
																		</Tooltip>
																	</TooltipProvider>
																	<TooltipProvider delayDuration={0}>
																		<Tooltip>
																			<TooltipTrigger asChild>
																				<Button
																					variant="secondary"
																					type="button"
																					isLoading={isLoadingServices}
																					onClick={() => {
																						if (cacheType === "cache") {
																							refetchServices();
																						} else {
																							setCacheType("cache");
																						}
																					}}
																				>
																					<DatabaseZap className="size-4 text-muted-foreground" />
																				</Button>
																			</TooltipTrigger>
																			<TooltipContent
																				side="left"
																				sideOffset={5}
																				className="max-w-40"
																			>
																				<p>
																					Cache: If you previously deployed this
																					compose, it will read the services
																					from the last deployment/fetch from
																					the repository
																				</p>
																			</TooltipContent>
																		</Tooltip>
																	</TooltipProvider>
																</>
															)}
															<TooltipProvider delayDuration={0}>
																<Tooltip>
																	<TooltipTrigger asChild>
																		<Button
																			variant="secondary"
																			type="button"
																			onClick={() => {
																				setIsManualInput(!isManualInput);
																				if (!isManualInput) {
																					field.onChange("");
																				}
																			}}
																		>
																			{isManualInput ? (
																				<RefreshCw className="size-4 text-muted-foreground" />
																			) : (
																				<span className="text-xs text-muted-foreground">
																					Manual
																				</span>
																			)}
																		</Button>
																	</TooltipTrigger>
																	<TooltipContent
																		side="left"
																		sideOffset={5}
																		className="max-w-40"
																	>
																		<p>
																			{isManualInput
																				? "Switch to service selection"
																				: "Enter service name manually"}
																		</p>
																	</TooltipContent>
																</Tooltip>
															</TooltipProvider>
														</div>

														<FormMessage />
													</FormItem>
												)}
											/>
										</div>
									)}
								</div>
								<FormField
									control={form.control}
									name="host"
									render={({ field }) => (
										<FormItem>
											{!isRestrictionEnabled &&
												!canGenerateTraefikMeDomains &&
												field.value.includes("sslip.io") && (
													<AlertBlock type="warning">
														You need to set an IP address in your{" "}
														<Link
															href="/dashboard/settings/server"
															className="text-primary"
														>
															{application?.serverId
																? "Remote Servers -> Server -> Edit Server -> Update IP Address"
																: "Web Server -> Server -> Update Server IP"}
														</Link>{" "}
														to make your sslip.io domain work.
													</AlertBlock>
												)}
											{!isRestrictionEnabled && isTraefikMeDomain && (
												<AlertBlock type="info">
													<strong>Note:</strong> sslip.io is a public HTTP
													service and does not support SSL/HTTPS. HTTPS and
													certificate options will not have any effect.
												</AlertBlock>
											)}

											{isRestrictionEnabled ? (
												<>
													<div className="space-y-4">
														<div>
															<FormLabel>Subdomain</FormLabel>
															<div className="flex gap-2">
																<Input
																	placeholder="my-app"
																	value={subdomain}
																	onChange={(e) =>
																		setSubdomain(
																			e.target.value.toLowerCase().trim(),
																		)
																	}
																/>
																<TooltipProvider delayDuration={0}>
																	<Tooltip>
																		<TooltipTrigger asChild>
																			<Button
																				variant="secondary"
																				type="button"
																				onClick={() => {
																					const randomSubdomain = `${application?.appName || "app"}-${Math.random().toString(36).substring(2, 8)}`;
																					setSubdomain(randomSubdomain);
																				}}
																			>
																				<Dices className="size-4 text-muted-foreground" />
																			</Button>
																		</TooltipTrigger>
																		<TooltipContent
																			side="left"
																			sideOffset={5}
																			className="max-w-[10rem]"
																		>
																			<p>Generate random subdomain</p>
																		</TooltipContent>
																	</Tooltip>
																</TooltipProvider>
															</div>
														</div>

														{baseDomains.length > 1 ? (
															<div>
																<FormLabel>Domain</FormLabel>
																<Select
																	value={selectedBaseDomain}
																	onValueChange={setSelectedBaseDomain}
																>
																	<SelectTrigger>
																		<SelectValue placeholder="Select a domain" />
																	</SelectTrigger>
																	<SelectContent>
																		{baseDomains.map((domain) => (
																			<SelectItem key={domain} value={domain}>
																				{domain}
																			</SelectItem>
																		))}
																	</SelectContent>
																</Select>
															</div>
														) : (
															<div>
																<FormLabel>Domain</FormLabel>
																<Input
																	value={selectedBaseDomain}
																	disabled
																	className="bg-muted"
																/>
															</div>
														)}

														{subdomain && selectedBaseDomain && (
															<div className="p-3 bg-muted rounded-lg">
																<span className="text-sm text-muted-foreground">
																	Preview:{" "}
																</span>
																<span className="font-mono">
																	{subdomain}.{selectedBaseDomain}
																</span>
															</div>
														)}
													</div>
													<input type="hidden" {...field} />
												</>
											) : (
												<>
													<FormLabel>Host</FormLabel>
													<div className="flex gap-2">
														<FormControl>
															<Input
																placeholder="example.com, *.example.com, or *.sub.example.com"
																{...field}
															/>
														</FormControl>
														{!restrictionPending && !domainRestriction && (
															<TooltipProvider delayDuration={0}>
																<Tooltip>
																	<TooltipTrigger asChild>
																		<Button
																			variant="secondary"
																			type="button"
																			isLoading={isLoadingGenerate}
																			onClick={() => {
																				generateDomain({
																					appName: application?.appName || "",
																					serverId: application?.serverId || "",
																					projectId,
																				})
																					.then((generated) => {
																						field.onChange(generated.domain);
																					})
																					.catch((err) => {
																						toast.error(err.message);
																					});
																			}}
																		>
																			<Dices className="size-4 text-muted-foreground" />
																		</Button>
																	</TooltipTrigger>
																	<TooltipContent
																		side="left"
																		sideOffset={5}
																		className="max-w-56"
																	>
																		{generatedBaseDomain ? (
																			<p>
																				Generate a domain under{" "}
																				<span className="font-mono">
																					*.{generatedBaseDomain}
																				</span>
																			</p>
																		) : (
																			<p>Generate sslip.io domain</p>
																		)}
																	</TooltipContent>
																</Tooltip>
															</TooltipProvider>
														)}
													</div>
													{domainRestriction && (
														<FormDescription>
															Allowed: {domainRestriction.patterns.join(", ")}
															{domainRestriction.requireHttps &&
																" (HTTPS required)"}
														</FormDescription>
													)}
												</>
											)}

											<FormMessage />
											{field.value && field.value.includes("*") && (
												<div className="text-sm text-muted-foreground mt-1">
													<p>
														Wildcard subdomains will match any subdomain at the
														specified level
													</p>
													<div>
														<code>*.example.com</code> will match{" "}
														<code>api.example.com</code>,{" "}
														<code>app.example.com</code>, etc.
													</div>
												</div>
											)}
											{dodomainConfigured &&
												!isRestrictionEnabled &&
												isDoDomainConnectableHost(field.value) && (
													<DoDomainHostCheck host={field.value} />
												)}
										</FormItem>
									)}
								/>

								<FormField
									control={form.control}
									name="path"
									render={({ field }) => {
										return (
											<FormItem>
												<FormLabel>Path</FormLabel>
												<FormControl>
													<Input placeholder={"/"} {...field} />
												</FormControl>
												<FormMessage />
											</FormItem>
										);
									}}
								/>

								<FormField
									control={form.control}
									name="internalPath"
									render={({ field }) => {
										return (
											<FormItem>
												<FormLabel>Internal Path</FormLabel>
												<FormDescription>
													The path where your application expects to receive
													requests internally (defaults to "/")
												</FormDescription>
												<FormControl>
													<Input placeholder={"/"} {...field} />
												</FormControl>
												<FormMessage />
											</FormItem>
										);
									}}
								/>

								<FormField
									control={form.control}
									name="stripPath"
									render={({ field }) => (
										<FormItem className="flex flex-row items-center justify-between p-3 border rounded-lg shadow-xs">
											<div className="space-y-0.5">
												<FormLabel>Strip Path</FormLabel>
												<FormDescription>
													Remove the external path from the request before
													forwarding to the application
												</FormDescription>
												<FormMessage />
											</div>
											<FormControl>
												<Switch
													checked={field.value}
													onCheckedChange={field.onChange}
												/>
											</FormControl>
										</FormItem>
									)}
								/>

								<FormField
									control={form.control}
									name="port"
									render={({ field }) => {
										return (
											<FormItem>
												<FormLabel>Container Port</FormLabel>
												<FormDescription>
													The port where your application is running inside the
													container (e.g., 3000 for Node.js, 80 for Nginx, 8080
													for Java)
												</FormDescription>
												<FormControl>
													<NumberInput placeholder={"3000"} {...field} />
												</FormControl>
												<FormMessage />
											</FormItem>
										);
									}}
								/>

								<FormField
									control={form.control}
									name="useCustomEntrypoint"
									render={({ field }) => (
										<FormItem className="flex flex-row items-center justify-between p-3 mt-4 border rounded-lg shadow-xs">
											<div className="space-y-0.5">
												<FormLabel>Custom Entrypoint</FormLabel>
												<FormDescription>
													Use custom entrypoint for domain
													<br />
													"web" and/or "websecure" is used by default.
												</FormDescription>
												<FormMessage />
											</div>
											<FormControl>
												<Switch
													checked={field.value}
													onCheckedChange={(checked) => {
														field.onChange(checked);
														if (!checked) {
															form.setValue("customEntrypoint", undefined);
														}
													}}
												/>
											</FormControl>
										</FormItem>
									)}
								/>

								{useCustomEntrypoint && (
									<FormField
										control={form.control}
										name="customEntrypoint"
										render={({ field }) => (
											<FormItem className="w-full">
												<FormLabel>Entrypoint Name</FormLabel>
												<FormControl>
													<Input
														placeholder="Enter entrypoint name manually"
														{...field}
														className="w-full"
													/>
												</FormControl>
												<FormMessage />
											</FormItem>
										)}
									/>
								)}

								<FormField
									control={form.control}
									name="https"
									render={({ field }) => (
										<FormItem className="flex flex-row items-center justify-between p-3 mt-4 border rounded-lg shadow-xs">
											<div className="space-y-0.5">
												<FormLabel>HTTPS</FormLabel>
												<FormDescription>
													Automatically provision SSL Certificate.
												</FormDescription>
												<FormMessage />
											</div>
											<FormControl>
												<Switch
													checked={field.value}
													onCheckedChange={field.onChange}
												/>
											</FormControl>
										</FormItem>
									)}
								/>

								{https && (
									<>
										<FormField
											control={form.control}
											name="certificateType"
											render={({ field }) => {
												return (
													<FormItem>
														<FormLabel>Certificate Provider</FormLabel>
														<Select
															onValueChange={(value) => {
																if (value.startsWith("resolver:")) {
																	field.onChange("custom");
																	form.setValue(
																		"customCertResolver",
																		value.slice("resolver:".length),
																	);
																} else {
																	field.onChange(value);
																	if (
																		value !== "custom" ||
																		(customCertResolver &&
																			certificateResolvers?.includes(
																				customCertResolver,
																			))
																	) {
																		form.setValue(
																			"customCertResolver",
																			undefined,
																		);
																	}
																}
															}}
															value={certSelectValue}
														>
															<FormControl>
																<SelectTrigger>
																	<SelectValue placeholder="Select a certificate provider" />
																</SelectTrigger>
															</FormControl>
															<SelectContent>
																<SelectItem value={"none"}>None</SelectItem>
																<SelectItem value={"letsencrypt"}>
																	Let's Encrypt
																</SelectItem>
																<SelectItem value={"custom"}>Custom</SelectItem>
																{certificateResolvers
																	?.filter(
																		(resolver) => resolver !== "letsencrypt",
																	)
																	.map((resolver) => (
																		<SelectItem
																			key={resolver}
																			value={`resolver:${resolver}`}
																		>
																			{resolver}
																		</SelectItem>
																	))}
															</SelectContent>
														</Select>
														<FormDescription>
															{field.value === "none" && (
																<>
																	<strong>None</strong> serves TLS using any
																	certificate you created in the{" "}
																	<Link
																		href="/dashboard/settings/certificates"
																		className="text-primary"
																	>
																		Certificates
																	</Link>{" "}
																	section whose CN/SAN matches this host —
																	Traefik selects it automatically via SNI.
																</>
															)}
															{field.value === "letsencrypt" && (
																<>
																	<strong>Let's Encrypt</strong> auto-provisions
																	a certificate automatically for this host.
																</>
															)}
															{field.value === "custom" && (
																<>
																	<strong>Custom Resolver</strong> gets a
																	certificate from a cert resolver you added to
																	Traefik's static configuration (
																	<code>traefik.yml</code>). For a certificate
																	you uploaded, use <strong>None</strong>.
																</>
															)}
															{!field.value &&
																"Select a certificate provider to see how TLS will be served for this host."}
														</FormDescription>
														<FormMessage />
													</FormItem>
												);
											}}
										/>

										{certSelectValue === "custom" && (
											<FormField
												control={form.control}
												name="customCertResolver"
												render={({ field }) => {
													return (
														<FormItem>
															<FormLabel>Resolver Name</FormLabel>
															<FormDescription>
																The resolver's name in your Traefik static
																configuration, e.g. <code>myresolver</code>.
															</FormDescription>
															<FormControl>
																<Input
																	className="w-full"
																	placeholder="e.g. myresolver"
																	{...field}
																	value={field.value || ""}
																	onChange={(e) => {
																		field.onChange(e);
																		form.trigger("customCertResolver");
																	}}
																/>
															</FormControl>
															<FormMessage />
														</FormItem>
													);
												}}
											/>
										)}
									</>
								)}

								{!canPublishCloudflare &&
									(domainProtectionPolicy?.protectDomainsByDefault ||
										domainProtectionPolicy?.requireProtectedDomains) && (
										<div className="mt-4 border-t pt-4">
											<AlertBlock type="info">
												New domains are automatically protected with Cloudflare
												Access per your organization's policy.
											</AlertBlock>
										</div>
									)}

								{canPublishCloudflare && (
									<div className="flex flex-col gap-4 mt-4 border-t pt-4">
										<FormField
											control={form.control}
											name="publishToCloudflare"
											render={({ field }) => (
												<FormItem className="flex flex-row items-center justify-between p-3 border rounded-lg shadow-sm">
													<div className="space-y-0.5">
														<FormLabel>Publish via Cloudflare Tunnel</FormLabel>
														<FormDescription>
															Expose this domain through Cloudflare Tunnel — no
															open origin ports, with TLS terminated at
															Cloudflare's edge.
														</FormDescription>
														<FormMessage />
													</div>
													<FormControl>
														<Switch
															checked={field.value}
															onCheckedChange={field.onChange}
														/>
													</FormControl>
												</FormItem>
											)}
										/>

										{publishToCloudflare && (
											<>
												<AlertBlock type="info">
													Cloudflare terminates TLS at the edge and forwards to
													your app over HTTP. Set your Cloudflare SSL/TLS mode
													to <strong>Full</strong>; the HTTP→HTTPS redirect is
													skipped automatically for published domains.
												</AlertBlock>

												{(cloudflareIntegrations?.length ?? 0) === 0 ? (
													<AlertBlock type="warning">
														No Cloudflare integration found. Add one in{" "}
														<Link
															href="/dashboard/settings/cloudflare"
															className="text-primary"
														>
															Settings → Cloudflare Tunnel & Access
														</Link>
														.
													</AlertBlock>
												) : (
													<>
														<FormField
															control={form.control}
															name="cloudflareId"
															render={({ field }) => (
																<FormItem>
																	<FormLabel>Cloudflare Integration</FormLabel>
																	<Select
																		onValueChange={field.onChange}
																		value={field.value || ""}
																	>
																		<FormControl>
																			<SelectTrigger>
																				<SelectValue placeholder="Select an integration" />
																			</SelectTrigger>
																		</FormControl>
																		<SelectContent>
																			{cloudflareIntegrations?.map(
																				(integration) => (
																					<SelectItem
																						key={integration.cloudflareId}
																						value={integration.cloudflareId}
																					>
																						{integration.name}
																					</SelectItem>
																				),
																			)}
																		</SelectContent>
																	</Select>
																	<FormMessage />
																</FormItem>
															)}
														/>

														<FormField
															control={form.control}
															name="cloudflareTunnelMode"
															render={({ field }) => (
																<FormItem>
																	<FormLabel>Tunnel Mode</FormLabel>
																	<Select
																		onValueChange={field.onChange}
																		value={field.value || ""}
																	>
																		<FormControl>
																			<SelectTrigger>
																				<SelectValue placeholder="Select a mode" />
																			</SelectTrigger>
																		</FormControl>
																		<SelectContent>
																			<SelectItem value="shared-managed">
																				Shared (Dokploy-managed connector)
																			</SelectItem>
																			<SelectItem value="existing-instance">
																				Existing tunnel
																			</SelectItem>
																		</SelectContent>
																	</Select>
																	<FormDescription>
																		Shared lets Dokploy create and run the
																		connector. Existing routes through one of
																		your remotely-managed tunnels.
																	</FormDescription>
																	<FormMessage />
																</FormItem>
															)}
														/>

														{cloudflareTunnelMode === "existing-instance" && (
															<FormField
																control={form.control}
																name="cloudflareTunnelId"
																render={({ field }) => (
																	<FormItem>
																		<FormLabel>Existing Tunnel</FormLabel>
																		<Select
																			onValueChange={field.onChange}
																			value={field.value || ""}
																		>
																			<FormControl>
																				<SelectTrigger>
																					<SelectValue placeholder="Select a tunnel" />
																				</SelectTrigger>
																			</FormControl>
																			<SelectContent>
																				{cloudflareTunnels?.map((tunnel) => (
																					<SelectItem
																						key={tunnel.id}
																						value={tunnel.id}
																					>
																						{tunnel.name}
																					</SelectItem>
																				))}
																			</SelectContent>
																		</Select>
																		<FormMessage />
																	</FormItem>
																)}
															/>
														)}

														{cloudflareAvailability &&
															!cloudflareAvailability.available && (
																<AlertBlock type="warning">
																	{cloudflareAvailability.reason ??
																		"This host can't be published through Cloudflare."}
																</AlertBlock>
															)}
													</>
												)}
											</>
										)}
									</div>
								)}

								<FormField
									control={form.control}
									name="middlewares"
									render={({ field }) => (
										<FormItem>
											<div className="flex items-center gap-2">
												<FormLabel>Middlewares</FormLabel>
												<TooltipProvider>
													<Tooltip>
														<TooltipTrigger type="button">
															<div className="size-4 rounded-full bg-muted flex items-center justify-center text-[10px] font-bold">
																?
															</div>
														</TooltipTrigger>
														<TooltipContent className="max-w-[300px]">
															<p>
																Add Traefik middleware references. Middlewares
																must be defined in your Traefik configuration.
															</p>
														</TooltipContent>
													</Tooltip>
												</TooltipProvider>
											</div>
											<div className="flex flex-wrap gap-2 mb-2">
												{field.value?.map((name, index) => (
													<Badge key={index} variant="secondary">
														{name}
														<X
															className="ml-1 size-3 cursor-pointer"
															onClick={() => {
																const newMiddlewares = [...(field.value || [])];
																newMiddlewares.splice(index, 1);
																form.setValue("middlewares", newMiddlewares);
															}}
														/>
													</Badge>
												))}
											</div>
											<FormControl>
												<div className="flex gap-2">
													<Input
														placeholder="e.g., rate-limit@file, auth@file"
														onKeyDown={(e) => {
															if (e.key === "Enter") {
																e.preventDefault();
																const input = e.currentTarget;
																const value = input.value.trim();
																if (value && !field.value?.includes(value)) {
																	form.setValue("middlewares", [
																		...(field.value || []),
																		value,
																	]);
																	input.value = "";
																}
															}
														}}
													/>
													<Button
														type="button"
														variant="secondary"
														onClick={() => {
															const input = document.querySelector(
																'input[placeholder="e.g., rate-limit@file, auth@file"]',
															) as HTMLInputElement;
															const value = input.value.trim();
															if (value && !field.value?.includes(value)) {
																form.setValue("middlewares", [
																	...(field.value || []),
																	value,
																]);
																input.value = "";
															}
														}}
													>
														Add
													</Button>
												</div>
											</FormControl>
											<FormMessage />
										</FormItem>
									)}
								/>
							</div>
						</div>
					</form>

					<DialogFooter className="gap-2">
						{domainId &&
							dodomainConfigured &&
							data?.host &&
							!data.previewDeploymentId &&
							isDoDomainConnectableHost(data.host) && (
								<DoDomainSendConnectLinkButton
									domainId={domainId}
									host={data.host}
									onChanged={() => {
										refetch();
										if (type === "application") {
											void utils.domain.byApplicationId.invalidate({
												applicationId: id,
											});
										} else {
											void utils.domain.byComposeId.invalidate({
												composeId: id,
											});
										}
									}}
								/>
							)}
						<Button isLoading={isPending} form="hook-form" type="submit">
							{dictionary.submit}
						</Button>
					</DialogFooter>
				</Form>
			</DialogContent>
		</Dialog>
	);
};
