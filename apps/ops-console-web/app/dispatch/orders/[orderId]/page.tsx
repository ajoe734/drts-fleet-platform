import { redirect } from "next/navigation";

type DispatchOrderDeepLinkPageProps = {
  params: Promise<{ orderId: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

/**
 * Resolves the packages/contracts ui-runtime deep link shape
 * (`/dispatch/orders/{orderId}`) to the actual detail route
 * (`/dispatch/{dispatchId}`), preserving any query string.
 */
export default async function DispatchOrderDeepLinkPage({
  params,
  searchParams,
}: DispatchOrderDeepLinkPageProps) {
  const { orderId } = await params;
  const resolvedSearchParams = (await searchParams) ?? {};
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(resolvedSearchParams)) {
    if (Array.isArray(value)) {
      for (const entry of value) query.append(key, entry);
    } else if (value !== undefined) {
      query.set(key, value);
    }
  }
  const suffix = query.toString();
  redirect(
    `/dispatch/${encodeURIComponent(orderId)}${suffix ? `?${suffix}` : ""}`,
  );
}
