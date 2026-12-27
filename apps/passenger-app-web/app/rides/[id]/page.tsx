import { PassengerRidePage } from "../../../components/ride/passenger-ride-page";
import { notFound } from "next/navigation";
import { ReviewRideControls } from "../../../components/review-demo/ride-controls";
import { TrialAutoDriver } from "../../../components/trial/trial-auto-driver";

export default async function RideDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id } = await params;
  if (!id) return notFound();

  return (
    <>
      <TrialAutoDriver orderId={id} />
      <PassengerRidePage
        key={id}
        token={id}
        searchParams={await searchParams}
        kind="ride"
        authMode="id"
        reviewControls={<ReviewRideControls key={id} orderId={id} />}
      />
    </>
  );
}
