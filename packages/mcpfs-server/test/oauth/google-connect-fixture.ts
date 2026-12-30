// Expected consent contract for Connect All; independent of the runtime template registry.
export const GOOGLE_READ_SCOPES: Readonly<Record<string, string>> = {
  gmail: "gmail.readonly",
  "google-calendar": "calendar.readonly",
  "google-cloud-projects": "cloud-platform.read-only",
  "google-cloud-services": "cloud-platform.read-only",
  "google-docs": "documents.readonly",
  "google-drive": "drive.metadata.readonly",
  "google-people": "contacts.readonly",
  "google-sheets": "spreadsheets.readonly",
  "google-tasks": "tasks.readonly",
  youtube: "youtube.readonly",
};
export const GOOGLE_READ_TARGETS = Object.keys(GOOGLE_READ_SCOPES);
export const GOOGLE_WRITE_TARGETS = [
  "gmail-send",
  "google-calendar-write",
  "google-cloud-services-write",
  "google-docs-write",
  "google-drive-write",
  "google-people-write",
  "google-sheets-write",
  "google-tasks-write",
];
export const GOOGLE_TARGETS = [...GOOGLE_READ_TARGETS, ...GOOGLE_WRITE_TARGETS].sort();
