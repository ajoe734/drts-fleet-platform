import { EnterpriseGatePage } from "@/components/enterprise-state-page";

export default async function AuthRequiredPage({
  searchParams,
}: {
  searchParams?: Promise<{ error?: string | string[] }>;
}) {
  const params = await searchParams;
  return <EnterpriseGatePage kind="auth-required" loginError={params?.error} />;
}
