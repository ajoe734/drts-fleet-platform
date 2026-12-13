import type { EnterpriseBookingDirectory } from "@/lib/api-client";

export type DirectoryOption = { id: string; label: string; text: string };

// Employee numbers and address labels can themselves be duplicated.
function distinguish(options: DirectoryOption[]) {
  const counts = new Map<string, number>();
  for (const { label } of options)
    counts.set(label, (counts.get(label) ?? 0) + 1);
  return options.map((item) =>
    counts.get(item.label) === 1
      ? item
      : { ...item, label: item.label + " · " + item.id },
  );
}

export function embedDirectory(
  directory: EnterpriseBookingDirectory,
  tenantId: string,
) {
  const active = (row: { tenantId: string; activeFlag: boolean }) =>
    row.tenantId === tenantId && row.activeFlag === true;
  const passengers = directory.passengers
    .filter(active)
    .map(({ passengerId, fullName, employeeNo, departmentName }) => ({
      id: passengerId,
      text: fullName.trim(),
      label: [fullName, departmentName, employeeNo].filter(Boolean).join(" · "),
    }));
  const addresses = directory.addresses
    .filter(active)
    .map(({ addressId, addressName, addressText }) => ({
      id: addressId,
      text: addressText.trim(),
      label: [addressName, addressText].join(" · "),
    }));
  const centers = directory.costCenters
    .filter(active)
    .map(({ code, name }) => ({ code, name }));
  return {
    passengers: distinguish(passengers),
    addresses: distinguish(addresses),
    centers,
  };
}
