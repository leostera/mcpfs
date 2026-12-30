import { calendar, calendarWrite } from "./calendar.js";
import { docs, docsWrite } from "./docs.js";
import { cloudProjects, cloudServices, cloudServicesWrite } from "./cloud.js";
import { drive, driveWrite } from "./drive.js";
import { gmail, gmailSend } from "./gmail.js";
import { people, peopleWrite } from "./people.js";
import { sheets, sheetsWrite } from "./sheets.js";
import { tasks, tasksWrite } from "./tasks.js";
import { youtube } from "./youtube.js";

export const googleTemplates = [
  gmail, calendar, drive, docs, sheets, people, tasks, youtube,
  cloudProjects, cloudServices, cloudServicesWrite,
  gmailSend, calendarWrite, driveWrite, docsWrite, sheetsWrite, peopleWrite, tasksWrite,
] as const;
