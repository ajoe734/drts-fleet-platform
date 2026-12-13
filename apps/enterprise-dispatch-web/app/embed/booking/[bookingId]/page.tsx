import { renderBookingStatus } from "../../booking-status";

export default async function EmbedDetailPage({
  params,
}: {
  params: Promise<{ bookingId: string }>;
}) {
  return renderBookingStatus("booking", await params);
}
