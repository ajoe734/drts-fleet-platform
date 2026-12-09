import { useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { Tokens } from "@/components/ui/tokens";
import { ActionButton } from "@/components/ui/ActionButton";
import { useDriverLocale } from "@/lib/driver-locale-context";
import {
  driverMessage,
  localizeDriverText,
} from "@/lib/locale-presentation";
import {
  ACADEMY_NO_QUIZ_HINT,
  type AcademyCourseDetail,
  type QuizSubmissionAnswer,
  type QuizSubmissionCommand,
} from "./types";

interface QuizRunnerProps {
  course: AcademyCourseDetail;
  onSubmit: (command: QuizSubmissionCommand) => Promise<void>;
  onCancel: () => void;
  isSubmitting?: boolean;
}

export function QuizRunner({
  course,
  onSubmit,
  onCancel,
  isSubmitting = false,
}: QuizRunnerProps) {
  useDriverLocale();
  const [currentIndex, setCurrentIndex] = useState(0);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [validationError, setValidationError] = useState<string | null>(null);

  const questions = course.questions;
  const currentQuestion = questions[currentIndex];
  const totalQuestions = questions.length;
  const answeredCount = Object.keys(answers).length;

  const handleSelectOption = (questionId: string, optionId: string) => {
    setAnswers((prev) => ({
      ...prev,
      [questionId]: optionId,
    }));
    setValidationError(null);
  };

  const handleNext = () => {
    if (currentIndex < totalQuestions - 1) {
      setCurrentIndex((prev) => prev + 1);
    }
  };

  const handlePrevious = () => {
    if (currentIndex > 0) {
      setCurrentIndex((prev) => prev - 1);
    }
  };

  const handleSubmit = async () => {
    // Validate all questions are answered
    const unansweredQuestions = questions.filter((q) => !answers[q.questionId]);

    if (unansweredQuestions.length > 0) {
      setValidationError(driverMessage("m0875", [unansweredQuestions.length]));
      return;
    }

    const submissionAnswers: QuizSubmissionAnswer[] = questions.map((q) => ({
      questionId: q.questionId,
      selectedOptionId: answers[q.questionId]!,
    }));

    await onSubmit({
      courseVersion: course.version,
      answers: submissionAnswers,
    });
  };

  if (!currentQuestion) {
    return (
      <View style={styles.emptyContainer}>
        <Text style={styles.emptyText}>
          {localizeDriverText(ACADEMY_NO_QUIZ_HINT)}
        </Text>
        <ActionButton
          title={driverMessage("m0906")}
          variant="secondary"
          onPress={onCancel}
        />
      </View>
    );
  }

  return (
    <ScrollView contentContainerStyle={styles.container}>
      {/* Quiz Header Card */}
      <View style={styles.headerCard}>
        <View style={styles.topRow}>
          <Text style={styles.progressText}>
            {driverMessage("m1729", [answeredCount, totalQuestions])}
          </Text>
        </View>

        <Text style={styles.courseTitle}>
          {driverMessage("m1730", [course.title])}
        </Text>
        <Text style={styles.passingRequirement}>
          {driverMessage("m1731", [course.passingScore])}
        </Text>

        {/* Question jumper indicators */}
        <View style={styles.jumperRow}>
          {questions.map((q, idx) => {
            const isCurrent = idx === currentIndex;
            const isAnswered = Boolean(answers[q.questionId]);
            return (
              <Pressable
                key={q.questionId}
                style={[
                  styles.jumperDot,
                  isCurrent && styles.jumperDotCurrent,
                  isAnswered && !isCurrent && styles.jumperDotAnswered,
                ]}
                onPress={() => setCurrentIndex(idx)}
              >
                <Text
                  style={[
                    styles.jumperDotText,
                    isCurrent && styles.jumperDotTextCurrent,
                    isAnswered && !isCurrent && styles.jumperDotTextAnswered,
                  ]}
                >
                  {idx + 1}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {validationError && (
        <View style={styles.errorCard}>
          <Text style={styles.errorText}>
            {localizeDriverText(validationError)}
          </Text>
        </View>
      )}

      {/* Question Card */}
      <View style={styles.questionCard}>
        <View style={styles.questionHeader}>
          <View style={styles.questionBadge}>
            <Text style={styles.questionBadgeText}>
              {driverMessage("m1726", [currentIndex + 1])}
            </Text>
          </View>
        </View>

        <Text style={styles.questionPrompt}>{currentQuestion.prompt}</Text>

        {/* Options List */}
        <View style={styles.optionsList}>
          {currentQuestion.options.map((opt) => {
            const isSelected =
              answers[currentQuestion.questionId] === opt.optionId;
            return (
              <Pressable
                key={opt.optionId}
                style={[
                  styles.optionRow,
                  isSelected && styles.optionRowSelected,
                ]}
                onPress={() =>
                  handleSelectOption(currentQuestion.questionId, opt.optionId)
                }
              >
                <View
                  style={[
                    styles.radioCircle,
                    isSelected && styles.radioCircleSelected,
                  ]}
                >
                  {isSelected && <View style={styles.radioInner} />}
                </View>
                <Text
                  style={[
                    styles.optionText,
                    isSelected && styles.optionTextSelected,
                  ]}
                >
                  {opt.text}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {/* Navigation & Submit Buttons */}
      <View style={styles.buttonRow}>
        <ActionButton
          title={driverMessage("m0081")}
          variant="secondary"
          disabled={currentIndex === 0 || isSubmitting}
          onPress={handlePrevious}
        />

        {currentIndex < totalQuestions - 1 ? (
          <ActionButton
            title={driverMessage("m0099")}
            variant="primary"
            disabled={isSubmitting}
            onPress={handleNext}
          />
        ) : (
          <ActionButton
            title={
              isSubmitting ? driverMessage("m0531") : driverMessage("m1544")
            }
            variant="primary"
            disabled={isSubmitting}
            onPress={handleSubmit}
          />
        )}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: {
    padding: Tokens.spacing.lg,
    gap: Tokens.spacing.md,
  },
  emptyContainer: {
    padding: Tokens.spacing.xxl,
    alignItems: "center",
    gap: Tokens.spacing.md,
  },
  emptyText: {
    fontSize: 14,
    color: Tokens.colors.textMuted,
  },
  headerCard: {
    backgroundColor: Tokens.colors.surface,
    borderColor: Tokens.colors.border,
    borderWidth: 1,
    borderRadius: Tokens.radius.lg,
    padding: Tokens.spacing.lg,
    gap: Tokens.spacing.sm,
  },
  topRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  progressText: {
    fontSize: 12,
    fontFamily: Tokens.fonts.mono,
    color: Tokens.colors.textMuted,
  },
  courseTitle: {
    fontSize: 16,
    fontWeight: "700",
    color: Tokens.colors.text,
  },
  passingRequirement: {
    fontSize: 12,
    color: Tokens.colors.brandHi,
  },
  jumperRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: Tokens.spacing.xs,
    marginTop: Tokens.spacing.xs,
  },
  jumperDot: {
    width: 28,
    height: 28,
    borderRadius: Tokens.radius.sm,
    backgroundColor: Tokens.colors.surfaceLo,
    borderWidth: 1,
    borderColor: Tokens.colors.border,
    alignItems: "center",
    justifyContent: "center",
  },
  jumperDotCurrent: {
    backgroundColor: Tokens.colors.brandBg,
    borderColor: Tokens.colors.brandHi,
  },
  jumperDotAnswered: {
    backgroundColor: Tokens.colors.surfaceHi,
    borderColor: Tokens.colors.success,
  },
  jumperDotText: {
    fontSize: 11,
    fontWeight: "600",
    color: Tokens.colors.textMuted,
  },
  jumperDotTextCurrent: {
    color: Tokens.colors.brandHi,
    fontWeight: "700",
  },
  jumperDotTextAnswered: {
    color: Tokens.colors.success,
  },
  errorCard: {
    backgroundColor: Tokens.colors.dangerBg,
    borderColor: Tokens.colors.danger,
    borderWidth: 1,
    borderRadius: Tokens.radius.md,
    padding: Tokens.spacing.md,
  },
  errorText: {
    fontSize: 12,
    color: Tokens.colors.danger,
    fontWeight: "500",
  },
  questionCard: {
    backgroundColor: Tokens.colors.surface,
    borderColor: Tokens.colors.border,
    borderWidth: 1,
    borderRadius: Tokens.radius.lg,
    padding: Tokens.spacing.lg,
    gap: Tokens.spacing.md,
  },
  questionHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  questionBadge: {
    backgroundColor: Tokens.colors.brandBg,
    paddingHorizontal: Tokens.spacing.sm,
    paddingVertical: 2,
    borderRadius: Tokens.radius.xs,
    borderWidth: 1,
    borderColor: Tokens.colors.brandHi,
  },
  questionBadgeText: {
    fontSize: 11,
    color: Tokens.colors.brandHi,
    fontWeight: "700",
  },
  questionPrompt: {
    fontSize: 15,
    lineHeight: 22,
    fontWeight: "600",
    color: Tokens.colors.text,
  },
  optionsList: {
    gap: Tokens.spacing.sm,
  },
  optionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: Tokens.spacing.md,
    padding: Tokens.spacing.md,
    borderRadius: Tokens.radius.md,
    backgroundColor: Tokens.colors.surfaceLo,
    borderWidth: 1,
    borderColor: Tokens.colors.border,
  },
  optionRowSelected: {
    backgroundColor: Tokens.colors.brandBg,
    borderColor: Tokens.colors.brandHi,
  },
  radioCircle: {
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 2,
    borderColor: Tokens.colors.borderStrong,
    alignItems: "center",
    justifyContent: "center",
  },
  radioCircleSelected: {
    borderColor: Tokens.colors.brandHi,
  },
  radioInner: {
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: Tokens.colors.brandHi,
  },
  optionText: {
    flex: 1,
    fontSize: 14,
    color: Tokens.colors.text,
    lineHeight: 20,
  },
  optionTextSelected: {
    color: Tokens.colors.text,
    fontWeight: "600",
  },
  buttonRow: {
    flexDirection: "row",
    gap: Tokens.spacing.md,
    marginTop: Tokens.spacing.sm,
  },
});
