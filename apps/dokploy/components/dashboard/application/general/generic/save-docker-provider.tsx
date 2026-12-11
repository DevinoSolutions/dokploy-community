import { standardSchemaResolver as zodResolver } from "@hookform/resolvers/standard-schema";
import { useEffect } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";
import {
	Form,
	FormControl,
	FormDescription,
	FormField,
	FormItem,
	FormLabel,
	FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import {
	Select,
	SelectContent,
	SelectGroup,
	SelectItem,
	SelectLabel,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { refusalDescription } from "@/lib/refusal-description";
import { api } from "@/utils/api";
import { ConfirmableProviderSave } from "./confirmable-provider-save";

const DockerProviderSchema = z.object({
	dockerImage: z.string().min(1, {
		message: "Docker image is required",
	}),
	registryId: z.string().optional(),
	username: z.string().optional(),
	password: z.string().optional(),
	registryURL: z.string().optional(),
});

type DockerProvider = z.infer<typeof DockerProviderSchema>;

interface Props {
	applicationId: string;
}

export const SaveDockerProvider = ({ applicationId }: Props) => {
	const utils = api.useUtils();
	const { data } = api.application.one.useQuery({ applicationId });
	const { data: registries } = api.registry.all.useQuery();

	const { mutateAsync } = api.application.saveDockerProvider.useMutation();
	const form = useForm<DockerProvider>({
		defaultValues: {
			dockerImage: "",
			registryId: "none",
			password: "",
			username: "",
			registryURL: "",
		},
		resolver: zodResolver(DockerProviderSchema),
	});

	const watchRegistryId = form.watch("registryId");

	useEffect(() => {
		if (data) {
			form.reset({
				dockerImage: data.dockerImage || "",
				registryId: data.registryId || "none",
				password: data.password || "",
				username: data.username || "",
				registryURL: data.registryUrl || "",
			});
		}
	}, [form.reset, data?.applicationId, form]);

	const onSubmit = async (values: DockerProvider) => {
		const registryId =
			values.registryId && values.registryId !== "none"
				? values.registryId
				: null;

		await mutateAsync({
			dockerImage: values.dockerImage,
			applicationId,
			registryId,
			password: registryId ? null : values.password || null,
			username: registryId ? null : values.username || null,
			registryUrl: registryId ? null : values.registryURL || null,
		})
			.then(async () => {
				toast.success("Docker Provider Saved");
				await utils.application.one.invalidate({ applicationId });
			})
			.catch((error) => {
				toast.error("Error saving the Docker provider", {
					description: refusalDescription(error),
				});
			});
	};

	return (
		<Form {...form}>
			<form
				onSubmit={form.handleSubmit(onSubmit)}
				className="flex flex-col gap-4"
			>
				<div className="grid md:grid-cols-2 gap-4 ">
					<div className="space-y-4">
						<FormField
							control={form.control}
							name="dockerImage"
							render={({ field }) => (
								<FormItem>
									<div className="space-y-0.5">
										<FormLabel>Docker Image</FormLabel>
										<FormDescription>
											Include the registry unless it's a Docker Hub image.
										</FormDescription>
									</div>
									<FormControl>
										<Input
											placeholder="E.g. registry.example.com/app:latest"
											{...field}
										/>
									</FormControl>
									<FormMessage />
								</FormItem>
							)}
						/>
					</div>
					<FormField
						control={form.control}
						name="registryId"
						render={({ field }) => (
							<FormItem>
								<FormLabel>Registry</FormLabel>
								<Select onValueChange={field.onChange} value={field.value}>
									<SelectTrigger>
										<SelectValue placeholder="Select a registry" />
									</SelectTrigger>
									<SelectContent>
										<SelectGroup>
											<SelectItem value="none">Manual</SelectItem>
										</SelectGroup>
										{registries && registries.length > 0 && (
											<SelectGroup>
												<SelectLabel>Stored Registries</SelectLabel>
												{registries.map((registry) => (
													<SelectItem
														key={registry.registryId}
														value={registry.registryId}
													>
														{registry.registryName}
													</SelectItem>
												))}
											</SelectGroup>
										)}
									</SelectContent>
								</Select>
							</FormItem>
						)}
					/>
					{(!watchRegistryId || watchRegistryId === "none") && (
						<>
							<FormField
								control={form.control}
								name="registryURL"
								render={({ field }) => (
									<FormItem>
										<FormLabel>Registry URL</FormLabel>
										<FormControl>
											<Input placeholder="Registry URL" {...field} />
										</FormControl>
										<FormMessage />
									</FormItem>
								)}
							/>
							<div className="space-y-4">
								<FormField
									control={form.control}
									name="username"
									render={({ field }) => (
										<FormItem>
											<FormLabel>Username</FormLabel>
											<FormControl>
												<Input
													placeholder="Username"
													autoComplete="username"
													{...field}
												/>
											</FormControl>
											<FormMessage />
										</FormItem>
									)}
								/>
							</div>
							<div className="space-y-4">
								<FormField
									control={form.control}
									name="password"
									render={({ field }) => (
										<FormItem>
											<FormLabel>Password</FormLabel>
											<FormControl>
												<Input
													placeholder="Password"
													autoComplete="one-time-code"
													{...field}
													type="password"
												/>
											</FormControl>
											<FormMessage />
										</FormItem>
									)}
								/>
							</div>
						</>
					)}
				</div>

				<div className="flex flex-row justify-end">
					<ConfirmableProviderSave
						needsConfirmation={
							data?.sourceType === "github" &&
							data?.isPreviewDeploymentsActive === true
						}
						isLoading={form.formState.isSubmitting}
						onValidate={() => form.trigger()}
						onConfirm={form.handleSubmit(onSubmit)}
					>
						Save
					</ConfirmableProviderSave>
				</div>
			</form>
		</Form>
	);
};
