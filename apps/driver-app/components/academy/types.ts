import { driverMessage } from "@/lib/locale-presentation";
import type {
  AcademyCourseCategory,
  AcademyCourseDetail,
  AcademyCourseSummary,
  AcademyModule,
  DriverQuizAttemptDetail,
  DriverTrainingRecord,
  QuizQuestionOption,
  QuizQuestionPublic,
  QuizResultRecord,
  QuizSubmissionAnswer,
  QuizSubmissionCommand,
  TrainingStatus,
} from "@drts/contracts";

export type {
  AcademyCourseCategory,
  AcademyCourseDetail,
  AcademyCourseSummary,
  AcademyModule,
  DriverQuizAttemptDetail,
  DriverTrainingRecord,
  QuizQuestionOption,
  QuizQuestionPublic,
  QuizResultRecord,
  QuizSubmissionAnswer,
  QuizSubmissionCommand,
  TrainingStatus,
};

export function formatCategoryLabel(category: AcademyCourseCategory): string {
  switch (category) {
    case "compliance":
      return driverMessage("m0900");
    case "safety":
      return driverMessage("m0603");
    case "service_quality":
      return driverMessage("m0897");
    case "operations":
      return driverMessage("m1631");
    default:
      return category;
  }
}

export function formatTrainingStatusLabel(status: TrainingStatus): string {
  switch (status) {
    case "passed":
      return driverMessage("m0135");
    case "in_progress":
      return driverMessage("m1602");
    case "not_started":
      return driverMessage("m0398");
    case "failed":
      return driverMessage("m0395");
    case "expired":
      return driverMessage("m0184");
    default:
      return status;
  }
}

// Completion is recorded only by passing the course quiz (the API rejects a
// submission for a course without questions), so a course with no questions
// cannot be completed in the app.
export const ACADEMY_NO_QUIZ_HINT =
  "這門課目前沒有測驗，無法在 App 內完訓，請聯絡車行。";
