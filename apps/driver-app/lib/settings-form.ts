import { driverMessage } from "./locale-presentation";
import type {
  DriverProfileEmergencyContact,
  DriverProfileRecord,
  DriverSettings,
  UpdateDriverProfileCommand,
  UpdateDriverSettingsCommand,
} from "@drts/contracts";

export interface SettingsFormValues {
  language: string;
  notificationsEnabled: boolean;
  /** Legacy readback. Never used to authorize a platform. */
  autoAcceptEnabled: boolean;
  ownedAutoAcceptAllowed: boolean;
  ownedAutoAccept: boolean;
  maxAcceptRadius: string;
}

export interface ProfileFormValues {
  profileName: string;
  profileSurname?: string;
  profilePhone: string;
  profileEmail: string;
  emergencyName: string;
  emergencyPhone: string;
  emergencyRelationship: string;
}

export type SettingsFieldErrors = Partial<
  Record<keyof SettingsFormValues, string>
>;
export type ProfileFieldErrors = Partial<
  Record<Exclude<keyof ProfileFormValues, "profileSurname">, string>
> & { profileSurname?: "blank" | "clear" };

const MAX_RADIUS_KM = 200;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const DEFAULT_SETTINGS_VALUES: SettingsFormValues = {
  language: "zh-TW",
  notificationsEnabled: true,
  autoAcceptEnabled: false,
  ownedAutoAcceptAllowed: false,
  ownedAutoAccept: false,
  maxAcceptRadius: "",
};

export const DEFAULT_PROFILE_VALUES: ProfileFormValues = {
  profileName: "",
  profileSurname: "",
  profilePhone: "",
  profileEmail: "",
  emergencyName: "",
  emergencyPhone: "",
  emergencyRelationship: "",
};

export function settingsValuesFromRecord(
  record: DriverSettings,
): SettingsFormValues {
  return {
    language: record.language ?? "zh-TW",
    notificationsEnabled: record.notificationsEnabled ?? true,
    autoAcceptEnabled: record.autoAcceptEnabled ?? false,
    ownedAutoAcceptAllowed: record.autoAcceptAllowed?.owned === true,
    ownedAutoAccept: record.autoAcceptByPlatform?.owned === true,
    maxAcceptRadius:
      record.maxAcceptRadius != null ? String(record.maxAcceptRadius) : "",
  };
}

export function profileValuesFromRecord(
  record: DriverProfileRecord,
): ProfileFormValues {
  return {
    profileName: record.name ?? "",
    profileSurname: record.driverSurname ?? "",
    profilePhone: record.phone ?? "",
    profileEmail: record.email ?? "",
    emergencyName: record.emergencyContact?.name ?? "",
    emergencyPhone: record.emergencyContact?.phone ?? "",
    emergencyRelationship: record.emergencyContact?.relationship ?? "",
  };
}

export function settingsValuesEqual(
  a: SettingsFormValues,
  b: SettingsFormValues,
): boolean {
  return (
    a.language.trim() === b.language.trim() &&
    a.notificationsEnabled === b.notificationsEnabled &&
    a.ownedAutoAccept === b.ownedAutoAccept &&
    a.maxAcceptRadius.trim() === b.maxAcceptRadius.trim()
  );
}

export function profileValuesEqual(
  a: ProfileFormValues,
  b: ProfileFormValues,
): boolean {
  return (
    a.profileName.trim() === b.profileName.trim() &&
    (a.profileSurname ?? "").trim() === (b.profileSurname ?? "").trim() &&
    a.profilePhone.trim() === b.profilePhone.trim() &&
    a.profileEmail.trim() === b.profileEmail.trim() &&
    a.emergencyName.trim() === b.emergencyName.trim() &&
    a.emergencyPhone.trim() === b.emergencyPhone.trim() &&
    a.emergencyRelationship.trim() === b.emergencyRelationship.trim()
  );
}

export function validateSettingsValues(
  values: SettingsFormValues,
): SettingsFieldErrors {
  const errors: SettingsFieldErrors = {};

  const radius = values.maxAcceptRadius.trim();
  if (radius.length > 0) {
    if (!/^\d+$/.test(radius)) {
      errors.maxAcceptRadius = driverMessage("m1177");
    } else {
      const parsed = Number(radius);
      if (parsed <= 0) {
        errors.maxAcceptRadius = driverMessage("m1178");
      } else if (parsed > MAX_RADIUS_KM) {
        errors.maxAcceptRadius = driverMessage("m1176", [MAX_RADIUS_KM]);
      }
    }
  }

  return errors;
}

export function hasEmergencyInput(values: ProfileFormValues): boolean {
  return (
    values.emergencyName.trim().length > 0 ||
    values.emergencyPhone.trim().length > 0 ||
    values.emergencyRelationship.trim().length > 0
  );
}

export function validateProfileValues(
  values: ProfileFormValues,
  initial?: ProfileFormValues,
): ProfileFieldErrors {
  const errors: ProfileFieldErrors = {};

  const surname = values.profileSurname ?? "";
  if (!surname.trim()) {
    if ((initial?.profileSurname ?? "").trim()) {
      errors.profileSurname = "clear";
    } else if (surname.length > 0) {
      errors.profileSurname = "blank";
    }
  }

  if (!values.profileName.trim()) {
    errors.profileName = driverMessage("m0281");
  }

  const email = values.profileEmail.trim();
  if (email.length > 0 && !EMAIL_PATTERN.test(email)) {
    errors.profileEmail = driverMessage("m1465");
  }

  if (hasEmergencyInput(values)) {
    if (!values.emergencyName.trim()) {
      errors.emergencyName = driverMessage("m1381");
    }
    if (!values.emergencyPhone.trim()) {
      errors.emergencyPhone = driverMessage("m1382");
    }
  }

  return errors;
}

export function hasErrors(
  errors: SettingsFieldErrors | ProfileFieldErrors,
): boolean {
  return Object.values(errors).some((value) => Boolean(value));
}

export function buildSettingsCommand(
  values: SettingsFormValues,
  initial?: SettingsFormValues,
): UpdateDriverSettingsCommand {
  const radius = values.maxAcceptRadius.trim();
  const nextLanguage = values.language.trim();
  const includeLanguage =
    initial !== undefined &&
    nextLanguage.length > 0 &&
    nextLanguage !== initial.language.trim();
  return {
    ...(includeLanguage ? { language: nextLanguage } : {}),
    ...(initial?.notificationsEnabled !== values.notificationsEnabled && {
      notificationsEnabled: values.notificationsEnabled,
    }),
    ...(initial?.ownedAutoAcceptAllowed &&
      initial.ownedAutoAccept !== values.ownedAutoAccept && {
        autoAcceptByPlatform: { owned: values.ownedAutoAccept },
      }),
    ...(initial?.maxAcceptRadius.trim() !== radius && {
      maxAcceptRadius: radius ? Number(radius) : null,
    }),
  };
}

export function buildProfileCommand(
  values: ProfileFormValues,
  initial?: ProfileFormValues,
): UpdateDriverProfileCommand {
  const surnameError = validateProfileValues(values, initial).profileSurname;
  if (surnameError) throw new Error(`Invalid profileSurname: ${surnameError}`);
  const trimmedSurname = (values.profileSurname ?? "").trim();
  const trimmedName = values.profileName.trim();
  const trimmedPhone = values.profilePhone.trim();
  const trimmedEmail = values.profileEmail.trim();
  const trimmedEmergencyName = values.emergencyName.trim();
  const trimmedEmergencyPhone = values.emergencyPhone.trim();
  const trimmedEmergencyRelationship = values.emergencyRelationship.trim();

  const hasNextEmergency = hasEmergencyInput(values);
  let emergencyPatch:
    | { emergencyContact: DriverProfileEmergencyContact | null }
    | undefined;
  if (!initial) {
    emergencyPatch = {
      emergencyContact: hasNextEmergency
        ? {
            name: trimmedEmergencyName,
            phone: trimmedEmergencyPhone,
            relationship: trimmedEmergencyRelationship || null,
          }
        : null,
    };
  } else if (!hasNextEmergency) {
    if (hasEmergencyInput(initial)) {
      emergencyPatch = { emergencyContact: null };
    }
  } else if (!hasEmergencyInput(initial)) {
    const partial: Partial<DriverProfileEmergencyContact> = {
      name: trimmedEmergencyName,
      phone: trimmedEmergencyPhone,
      ...(trimmedEmergencyRelationship
        ? { relationship: trimmedEmergencyRelationship }
        : {}),
    };
    emergencyPatch = {
      emergencyContact: partial as DriverProfileEmergencyContact,
    };
  } else {
    const partial: Partial<DriverProfileEmergencyContact> = {};
    if (trimmedEmergencyName !== initial.emergencyName.trim()) {
      partial.name = trimmedEmergencyName;
    }
    if (trimmedEmergencyPhone !== initial.emergencyPhone.trim()) {
      partial.phone = trimmedEmergencyPhone;
    }
    if (
      trimmedEmergencyRelationship !== initial.emergencyRelationship.trim()
    ) {
      partial.relationship = trimmedEmergencyRelationship || null;
    }
    if (Object.keys(partial).length > 0) {
      emergencyPatch = {
        emergencyContact: partial as DriverProfileEmergencyContact,
      };
    }
  }
  return {
    ...(trimmedName !== initial?.profileName.trim() && { name: trimmedName }),
    ...(trimmedSurname &&
      trimmedSurname !== initial?.profileSurname?.trim() && {
        driverSurname: trimmedSurname,
      }),
    ...(trimmedPhone !== initial?.profilePhone.trim() && {
      phone: trimmedPhone || null,
    }),
    ...(trimmedEmail !== initial?.profileEmail.trim() && {
      email: trimmedEmail || null,
    }),
    ...emergencyPatch,
  };
}

export type SaveState = "idle" | "dirty" | "saving" | "saved" | "error";

export interface SaveStateInput {
  saving: boolean;
  dirty: boolean;
  hasValidation: boolean;
  lastResult: "success" | "error" | null;
}

export function deriveSaveState(input: SaveStateInput): SaveState {
  if (input.saving) {
    return "saving";
  }
  if (input.lastResult === "error") {
    return "error";
  }
  if (input.hasValidation && input.dirty) {
    return "dirty";
  }
  if (input.dirty) {
    return "dirty";
  }
  if (input.lastResult === "success") {
    return "saved";
  }
  return "idle";
}
