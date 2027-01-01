"use client";

import {
  BUREAU_REVIEW_CASES as CASES_ZH,
  BUREAU_REVIEW_CASES_EN as CASES_EN,
  BUREAU_REVIEW_SOURCE,
  BUREAU_REVIEW_STAGE_GROUPS as STAGE_GROUPS_ZH,
  BUREAU_REVIEW_STAGE_GROUPS_EN as STAGE_GROUPS_EN,
  BUREAU_REVIEW_TOTAL_STAGES,
} from "./content";
import {
  BUREAU_REVIEW_CURRENT_CASES as CURRENT_CASES_ZH,
  BUREAU_REVIEW_CURRENT_CASES_EN as CURRENT_CASES_EN,
  BUREAU_REVIEW_CURRENT_EVIDENCE,
  BUREAU_REVIEW_SHARED_RUN,
} from "./shared-run";
import { usePassengerLocale, usePassengerMessages } from "../../lib/i18n";
import { localizePassengerText } from "../../lib/locale-presentation";

export function BureauReviewContent({
  passengerOnly,
  entryBase,
}: {
  passengerOnly: boolean;
  entryBase: string | null;
}) {
  const { locale } = usePassengerLocale();
  const { bureau: t } = usePassengerMessages();
  const BUREAU_REVIEW_CASES = locale === "en-US" ? CASES_EN : CASES_ZH;
  const BUREAU_REVIEW_CURRENT_CASES =
    locale === "en-US" ? CURRENT_CASES_EN : CURRENT_CASES_ZH;
  const BUREAU_REVIEW_STAGE_GROUPS =
    locale === "en-US" ? STAGE_GROUPS_EN : STAGE_GROUPS_ZH;
  return (
    <main style={{ padding: 18, maxWidth: 860 }}>
      <h1>{t.title}</h1>
      <p role="status">
        {t.statusIntroPrefix}
        <code>/login</code>
        {t.statusIntroAnd}
        <code>/review</code>
        {t.statusIntroSuffix}
      </p>

      <section>
        <h2>{t.accessHeading}</h2>
        {entryBase !== null ? (
          <>
            <p>{t.accessAvailableIntro}</p>
            <ul>
              <li>
                <a href={`${entryBase}/login`}>{entryBase}/login</a>{" "}
                {t.loginLinkDesc}
              </li>
              <li>
                <a href={`${entryBase}/review`}>{entryBase}/review</a>{" "}
                {t.reviewLinkDesc}
              </li>
            </ul>
          </>
        ) : (
          <p role="alert">
            {t.noPublicUrlPrefix}
            <code>/login</code>
            {t.noPublicUrlMid}
            <code>
              docs/03-runbooks/passenger-bureau-browser-entry-20261018.md
            </code>
            {t.noPublicUrlSuffix}
          </p>
        )}
        <p>{t.driverScopeNote}</p>
        {!passengerOnly && (
          <p>
            {t.fullConfigPrefix}{" "}
            <code>
              docs/03-runbooks/passenger-bureau-browser-entry-20261018.md
            </code>
            {t.fullConfigSuffix}
          </p>
        )}
      </section>

      <section aria-labelledby="current-cases-heading">
        <h2 id="current-cases-heading">{t.currentCasesHeading}</h2>
        <p>{t.currentCasesIntro}</p>
        <p>{t.currentActorsNote}</p>
        <section aria-labelledby="current-evidence-heading">
          <h3 id="current-evidence-heading">{t.currentEvidenceHeading}</h3>
          <p>
            {t.currentHostedSummary(
              BUREAU_REVIEW_CURRENT_EVIDENCE.hosted.testCount,
              BUREAU_REVIEW_CURRENT_EVIDENCE.hosted.factCount,
              BUREAU_REVIEW_CURRENT_EVIDENCE.hosted.imageCount,
            )}
            <code>{BUREAU_REVIEW_CURRENT_EVIDENCE.hosted.sourceSha}</code>
          </p>
          <p>
            {t.currentSharedSummary(
              BUREAU_REVIEW_CURRENT_EVIDENCE.shared.testCount,
              BUREAU_REVIEW_CURRENT_EVIDENCE.shared.factCount,
              BUREAU_REVIEW_CURRENT_EVIDENCE.shared.imageCount,
            )}
            <code>{BUREAU_REVIEW_CURRENT_EVIDENCE.shared.sourceSha}</code>
          </p>
          <p>
            {t.sharedRunCheckedAtLabel}
            <time dateTime={BUREAU_REVIEW_CURRENT_EVIDENCE.shared.checkedAtUtc}>
              {BUREAU_REVIEW_CURRENT_EVIDENCE.shared.checkedAtUtc}
            </time>
            {t.currentSharedBatchLabel}
            <code>{BUREAU_REVIEW_CURRENT_EVIDENCE.shared.workflowRunId}</code>
            {t.currentDeploymentBatchLabel}
            <code>{BUREAU_REVIEW_CURRENT_EVIDENCE.shared.deploymentRunId}</code>
          </p>
          <p>{t.currentSharedLimits}</p>
        </section>
        <nav aria-label={t.currentIndexLabel}>
          <ol>
            {BUREAU_REVIEW_CURRENT_CASES.map((entry) => (
              <li key={entry.id}>
                <a href={`#current-${entry.id}`}>
                  {entry.id} {entry.title}
                </a>
              </li>
            ))}
          </ol>
        </nav>
        {BUREAU_REVIEW_CURRENT_CASES.map((entry) => (
          <article
            id={`current-${entry.id}`}
            key={entry.id}
            aria-labelledby={`current-${entry.id}-heading`}
            style={{ marginTop: 24 }}
          >
            <h3 id={`current-${entry.id}-heading`}>
              {entry.id} {entry.title}
            </h3>
            <p>{entry.status}</p>
            <p>
              <strong>{t.scenarioLabel}</strong>
              {locale === "en-US"
                ? entry.scenarios
                    .replace(/ 及 /g, " and ")
                    .replace(/^無$/, "None")
                : entry.scenarios}
            </p>
            <p>
              <strong>{t.preconditionLabel}</strong>
              {entry.preconditions}
            </p>
            <p>
              <strong>{t.currentStepsLabel}</strong>
            </p>
            <ol>
              {entry.steps.map((step, index) => (
                <li key={index}>{step}</li>
              ))}
            </ol>
            <p>
              <strong>{t.expectedLabel}</strong>
              {entry.expected}
            </p>
            <p>
              <strong>{t.currentVerifiedLabel}</strong>
              {entry.verified}
            </p>
            <p>
              <strong>{t.currentMissingLabel}</strong>
              {entry.missing}
            </p>
          </article>
        ))}
      </section>

      <section aria-labelledby="shared-run-heading">
        <h2 id="shared-run-heading">{t.sharedRunHeading}</h2>
        <p>{t.sharedRunScope}</p>
        <p>
          {t.sharedRunSourceLabel}
          <code>{BUREAU_REVIEW_SHARED_RUN.evidenceSourceSha}</code>
        </p>
        <p>
          {t.sharedRunCheckedAtLabel}
          <time dateTime={BUREAU_REVIEW_SHARED_RUN.checkedAtUtc}>
            {BUREAU_REVIEW_SHARED_RUN.checkedAtUtc}
          </time>
          {" · "}
          {t.sharedRunBatchLabel}
          <code>{BUREAU_REVIEW_SHARED_RUN.workflowRunId}</code>
        </p>
        <p>
          {t.sharedRunSummary(
            BUREAU_REVIEW_SHARED_RUN.orderCount,
            BUREAU_REVIEW_SHARED_RUN.coreStages,
            BUREAU_REVIEW_SHARED_RUN.additionalStages,
            BUREAU_REVIEW_SHARED_RUN.testCount,
            BUREAU_REVIEW_SHARED_RUN.testRetries,
          )}
        </p>
        <table>
          <thead>
            <tr>
              <th>{t.sharedRunGroupHeader}</th>
              <th>{t.sharedRunResultHeader}</th>
              <th>{t.sharedRunLimitsHeader}</th>
            </tr>
          </thead>
          <tbody>
            {t.sharedRunChecks.map((check) => (
              <tr key={check.label}>
                <th scope="row">{check.label}</th>
                <td>{check.result}</td>
                <td>{check.limits}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p>{t.sharedRunCancellationPolicy}</p>
        <p>{t.sharedRunSimulationLimits}</p>
      </section>

      <section>
        <h2>{t.verifiedCasesHeading}</h2>
        <p>{t.historicalScopeNote}</p>
        <p>
          {t.sourceSnapshotLabel}
          <code>{BUREAU_REVIEW_SOURCE.release}</code>
          {locale === "en-US" ? " (" : "（"}
          <code>{BUREAU_REVIEW_SOURCE.sourceSha}</code>
          {t.sourceSnapshotSeparator} {BUREAU_REVIEW_SOURCE.checkedAtUtc}
          {locale === "en-US" ? "." : "。"}
        </p>
        <table>
          <thead>
            <tr>
              <th>{t.stageGroupHeader}</th>
              <th>{t.stepCountHeader}</th>
              <th>{t.resultHeader}</th>
            </tr>
          </thead>
          <tbody>
            {BUREAU_REVIEW_STAGE_GROUPS.map((group) => (
              <tr key={group.label}>
                <td>{group.label}</td>
                <td>{group.count}</td>
                <td>
                  {group.allSingleAttemptPassed
                    ? localizePassengerText("單次嘗試全數通過", locale)
                    : localizePassengerText("未全數通過", locale)}
                </td>
              </tr>
            ))}
            <tr>
              <td>
                <strong>{t.totalLabel}</strong>
              </td>
              <td>
                <strong>{BUREAU_REVIEW_TOTAL_STAGES}</strong>
              </td>
              <td />
            </tr>
          </tbody>
        </table>
      </section>

      <section aria-labelledby="historical-cases-heading">
        <h2 id="historical-cases-heading">{t.caseListHeading}</h2>
        <p>{t.caseListIntro}</p>
        {BUREAU_REVIEW_CASES.map((entry) => (
          <details key={entry.id} style={{ marginBottom: 10 }}>
            <summary>
              <strong>{entry.id}</strong> {entry.title} — {entry.status}
            </summary>
            <div style={{ paddingLeft: 16 }}>
              <p>
                <strong>{t.scenarioLabel}</strong>
                {locale === "en-US"
                  ? entry.scenarios
                      .replace(/ 及 /g, " and ")
                      .replace(/^無$/, "None")
                  : entry.scenarios}
              </p>
              <p>
                <strong>{t.preconditionLabel}</strong>
                {entry.preconditions}
              </p>
              <p>
                <strong>{t.stepsLabel}</strong>
              </p>
              <ol>
                {entry.steps.map((step, index) => (
                  <li key={index}>{step}</li>
                ))}
              </ol>
              <p>
                <strong>{t.expectedLabel}</strong>
                {entry.expected}
              </p>
              <p>
                <strong>{t.verifiedLabel}</strong>
                {entry.verified}
              </p>
              <p>
                <strong>{t.missingLabel}</strong>
                {entry.missing}
              </p>
            </div>
          </details>
        ))}
      </section>

      <section>
        <h2>{t.archiveHeading}</h2>
        <p>
          {t.archivePrefix}
          <code>{BUREAU_REVIEW_SOURCE.offlinePackage.fileEntries}</code>{" "}
          {t.archiveMid}{" "}
          <code>{BUREAU_REVIEW_SOURCE.offlinePackage.sha256}</code>
          {t.archiveSuffix}
        </p>
      </section>
    </main>
  );
}
