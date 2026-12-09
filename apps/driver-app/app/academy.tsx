import { useCallback, useEffect, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useRouter } from "expo-router";
import { ActionButton } from "@/components/ui/ActionButton";
import { AppScreen } from "@/components/ui/AppScreen";
import { EmptyState } from "@/components/ui/EmptyState";
import { ErrorBanner } from "@/components/ui/ErrorBanner";
import { PageHeader } from "@/components/ui/PageHeader";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { Tokens } from "@/components/ui/tokens";
import { formatDriverError, getDriverClient } from "@/lib/api-client";
import { useDriverLocale } from "@/lib/driver-locale-context";
import {
  driverMessage,
  localizeDriverText,
} from "@/lib/locale-presentation";
import {
  CourseCard,
  ModuleReader,
  QuizResultView,
  QuizRunner,
  TrainingRecordsList,
  type AcademyCourseDetail,
  type AcademyCourseSummary,
  type DriverQuizAttemptDetail,
  type DriverTrainingRecord,
  type QuizResultRecord,
  type QuizSubmissionCommand,
} from "@/components/academy";

type TabKey = "courses" | "records";
type ViewMode = "list" | "detail" | "quiz" | "result";

export default function DriverAcademyScreen() {
  useDriverLocale();
  const router = useRouter();
  const [activeTab, setActiveTab] = useState<TabKey>("courses");
  const [viewMode, setViewMode] = useState<ViewMode>("list");

  const [courses, setCourses] = useState<AcademyCourseSummary[]>([]);
  const [records, setRecords] = useState<DriverTrainingRecord[]>([]);
  const [selectedCourse, setSelectedCourse] =
    useState<AcademyCourseDetail | null>(null);
  const [quizResult, setQuizResult] = useState<
    QuizResultRecord | DriverQuizAttemptDetail | null
  >(null);

  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isDetailLoading, setIsDetailLoading] = useState<boolean>(false);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  // List-view errors (loading courses, opening a course) and quiz-submit
  // errors are kept apart: a background list refresh that fails after a
  // successful submit must not show up on the next quiz.
  const [error, setError] = useState<string | (() => string) | null>(null);
  const [quizError, setQuizError] = useState<string | (() => string) | null>(
    null,
  );

  const loadData = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const client = getDriverClient();
      const [courseRes, recordRes] = await Promise.all([
        client.listAcademyCourses(),
        client.listDriverTrainingRecords(),
      ]);
      setCourses(courseRes.items ?? []);
      setRecords(recordRes.items ?? []);
    } catch (err) {
      setError(() => () =>
        localizeDriverText(formatDriverError(err, driverMessage("m1462"))),
      );
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleSelectCourse = async (courseSummary: AcademyCourseSummary) => {
    setIsDetailLoading(true);
    setError(null);
    try {
      const client = getDriverClient();
      const detail = await client.getAcademyCourse(courseSummary.courseId);
      setSelectedCourse(detail);
      setViewMode("detail");
    } catch (err) {
      setError(() => () =>
        localizeDriverText(formatDriverError(err, driverMessage("m1293"))),
      );
    } finally {
      setIsDetailLoading(false);
    }
  };

  const handleSelectRecordCourse = async (courseId: string) => {
    setIsDetailLoading(true);
    setError(null);
    try {
      const client = getDriverClient();
      const detail = await client.getAcademyCourse(courseId);
      setSelectedCourse(detail);
      setViewMode("detail");
    } catch (err) {
      setError(() => () =>
        localizeDriverText(formatDriverError(err, driverMessage("m1293"))),
      );
    } finally {
      setIsDetailLoading(false);
    }
  };

  const handleStartQuiz = () => {
    setQuizError(null);
    setViewMode("quiz");
  };

  const handleCancelQuiz = () => {
    setQuizError(null);
    setViewMode("detail");
  };

  const handleSubmitQuiz = async (command: QuizSubmissionCommand) => {
    if (!selectedCourse) return;
    setIsSubmitting(true);
    setQuizError(null);
    try {
      const client = getDriverClient();
      const result = await client.submitQuiz(selectedCourse.courseId, command);
      setQuizResult(result);
      setViewMode("result");
      // Refresh list in background so new score and status are immediately updated
      void loadData();
    } catch (err) {
      setQuizError(() => () =>
        localizeDriverText(formatDriverError(err, driverMessage("m1283"))),
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleRetakeQuiz = () => {
    setQuizResult(null);
    setQuizError(null);
    setViewMode("quiz");
  };

  const handleBackToCourses = () => {
    setSelectedCourse(null);
    setQuizResult(null);
    setViewMode("list");
  };

  const renderBackButton = (
    onPress: () => void,
    label = driverMessage("m0906"),
  ) => (
    <Pressable
      onPress={onPress}
      style={{
        paddingVertical: 6,
        paddingHorizontal: 12,
        borderRadius: Tokens.radius.sm,
        backgroundColor: Tokens.colors.surfaceLo,
        borderWidth: 1,
        borderColor: Tokens.colors.border,
      }}
    >
      <Text
        style={{
          fontSize: 12,
          color: Tokens.colors.textMuted,
          fontWeight: "600",
        }}
      >
        {label}
      </Text>
    </Pressable>
  );

  // If in quiz mode
  if (viewMode === "quiz" && selectedCourse) {
    return (
      <AppScreen testID="academy-quiz-screen">
        <PageHeader
          title={driverMessage("m1552")}
          subtitle={selectedCourse.title}
          rightElement={renderBackButton(
            handleCancelQuiz,
            driverMessage("m0894"),
          )}
        />
        {/* A failed submit must stay visible here; the list-view banner is not
            rendered while the quiz is open. */}
        {quizError ? (
          <View style={styles.errorWrapper}>
            <ErrorBanner message={localizeDriverText(quizError)} />
          </View>
        ) : null}
        <QuizRunner
          course={selectedCourse}
          onSubmit={handleSubmitQuiz}
          onCancel={handleCancelQuiz}
          isSubmitting={isSubmitting}
        />
      </AppScreen>
    );
  }

  // If in quiz result mode
  if (viewMode === "result" && selectedCourse && quizResult) {
    return (
      <AppScreen testID="academy-result-screen">
        <PageHeader
          title={driverMessage("m1286")}
          subtitle={selectedCourse.title}
          rightElement={renderBackButton(
            handleBackToCourses,
            driverMessage("m0598"),
          )}
        />
        <QuizResultView
          result={quizResult}
          passingScore={selectedCourse.passingScore}
          onRetake={handleRetakeQuiz}
          onBackToCourses={handleBackToCourses}
        />
      </AppScreen>
    );
  }

  // If in course detail mode
  if (viewMode === "detail" && selectedCourse) {
    return (
      <AppScreen testID="academy-detail-screen">
        <PageHeader
          title={driverMessage("m1556")}
          subtitle={selectedCourse.title}
          rightElement={renderBackButton(
            handleBackToCourses,
            driverMessage("m0595"),
          )}
        />
        <ModuleReader course={selectedCourse} onStartQuiz={handleStartQuiz} />
      </AppScreen>
    );
  }

  // Default: List view (courses or records)
  return (
    <AppScreen testID="academy-screen">
      <PageHeader
        title={driverMessage("m0284")}
        subtitle={driverMessage("m1150")}
        rightElement={renderBackButton(() => {
          if (router.canGoBack()) {
            router.back();
          } else {
            router.push("/");
          }
        }, driverMessage("m0105"))}
      />

      <View style={styles.container}>
        {/* Navigation Tabs */}
        <View style={styles.tabContainer}>
          <SegmentedControl
            options={[
              {
                value: "courses",
                label: driverMessage("m1557", [courses.length]),
              },
              {
                value: "records",
                label: driverMessage("m0721", [records.length]),
              },
            ]}
            selectedValue={activeTab}
            onValueChange={(val: string) => setActiveTab(val as TabKey)}
          />
        </View>

        {error && (
          <View style={styles.errorWrapper}>
            <ErrorBanner message={localizeDriverText(error)} />
            <ActionButton
              title={driverMessage("m1025")}
              variant="secondary"
              onPress={loadData}
            />
          </View>
        )}

        {(isLoading || isDetailLoading) && (
          <View style={styles.loadingWrapper}>
            <ActivityIndicator size="large" color={Tokens.colors.brandHi} />
            <Text style={styles.loadingText}>
              {isDetailLoading
                ? driverMessage("m0437")
                : driverMessage("m0424")}
            </Text>
          </View>
        )}

        {!isLoading && !isDetailLoading && (
          <ScrollView contentContainerStyle={styles.scrollContent}>
            {activeTab === "courses" ? (
              courses.length === 0 ? (
                <EmptyState
                  title={driverMessage("m0500")}
                  description={driverMessage("m1383")}
                />
              ) : (
                <View style={styles.courseList}>
                  {courses.map((course) => (
                    <CourseCard
                      key={course.courseId}
                      course={course}
                      onSelect={handleSelectCourse}
                    />
                  ))}
                </View>
              )
            ) : (
              <TrainingRecordsList
                records={records}
                onSelectCourse={handleSelectRecordCourse}
              />
            )}
          </ScrollView>
        )}
      </View>
    </AppScreen>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  tabContainer: {
    paddingHorizontal: Tokens.spacing.lg,
    paddingVertical: Tokens.spacing.sm,
  },
  errorWrapper: {
    paddingHorizontal: Tokens.spacing.lg,
    marginBottom: Tokens.spacing.sm,
    gap: Tokens.spacing.xs,
  },
  loadingWrapper: {
    padding: Tokens.spacing.xxl,
    alignItems: "center",
    justifyContent: "center",
    gap: Tokens.spacing.sm,
  },
  loadingText: {
    fontSize: 13,
    color: Tokens.colors.textMuted,
  },
  scrollContent: {
    padding: Tokens.spacing.lg,
    paddingBottom: Tokens.spacing.xxl * 2,
  },
  courseList: {
    gap: Tokens.spacing.md,
  },
});
