package org.formulaforge.android.provider

import java.time.Instant
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import org.formulaforge.android.domain.FormulaCandidateSource
import org.formulaforge.android.domain.FormulaImage
import org.formulaforge.android.domain.FormulaCaseWorkflow
import org.formulaforge.android.domain.FormulaReviewDecision
import org.formulaforge.android.domain.FormulaRun
import org.formulaforge.android.domain.ProviderProfile
import org.formulaforge.android.domain.ProviderRole
import org.formulaforge.android.domain.RecognitionSource
import org.formulaforge.android.domain.ReviewRepository
import org.formulaforge.android.security.CredentialStore
import org.formulaforge.android.security.useSecret
import org.formulaforge.android.source.FormulaSourceReader

class RecognitionCoordinator(
    private val sourceReader: FormulaSourceReader,
    private val credentials: CredentialStore,
    private val providers: FormulaProviderRegistry,
    private val repository: ReviewRepository,
    private val workflow: FormulaCaseWorkflow,
) {
    private val globalPermits = Semaphore(2)
    private val profilePermits = ConcurrentHashMap<String, Semaphore>()

    suspend fun recognize(localId: String, source: RecognitionSource, profile: ProviderProfile) {
        require(ProviderRole.RECOGNITION in profile.roles)
        val snapshot = repository.get(localId)
        val expectedRevision = snapshot.formulaCase.revision
        val image = sourceReader.read(source)
        if (image.imageIdentity != snapshot.formulaCase.imageIdentity) {
            repository.update(localId, expectedRevision) { workflow.markStale(it, image.imageIdentity) }
            throw IllegalStateException("Formula image changed; review record is now stale")
        }
        withProviderPermit(profile) {
            val credential = credentials.get(profile.credentialRef)
                ?: throw IllegalStateException("Provider credential is missing")
            credential.useSecret { secret ->
                val adapter = providers.get(profile)
                val started = Instant.now()
                val output = adapter.recognize(RecognitionRequest(profile, secret, image))
                val completed = Instant.now()
                val run = run(profile, ProviderRole.RECOGNITION, started, completed, output.requestId, output.usage)
                repository.update(localId, expectedRevision) { current ->
                    workflow.appendModelCandidate(
                        current,
                        expectedRevision,
                        image.imageIdentity,
                        output.latex,
                        FormulaCandidateSource.RECOGNITION,
                        run,
                    )
                }
            }
        }
    }

    suspend fun recognize(localId: String, profile: ProviderProfile) {
        val record = repository.get(localId)
        recognizeImage(
            localId,
            profile,
            FormulaImage(record.image.copyOf(), "image/png", record.formulaCase.imageIdentity),
        )
    }

    suspend fun review(localId: String, source: RecognitionSource, profile: ProviderProfile) {
        require(ProviderRole.REVIEW in profile.roles)
        val snapshot = repository.get(localId)
        val expectedRevision = snapshot.formulaCase.revision
        val candidate = snapshot.formulaCase.candidates.firstOrNull {
            it.id == snapshot.formulaCase.selectedCandidateId
        } ?: throw IllegalStateException("No selected candidate to review")
        val image = sourceReader.read(source)
        require(image.imageIdentity == snapshot.formulaCase.imageIdentity) { "Formula image changed" }
        reviewImage(localId, profile, image, snapshot, candidate)
    }

    suspend fun review(localId: String, profile: ProviderProfile) {
        val record = repository.get(localId)
        val candidate = record.formulaCase.candidates.firstOrNull {
            it.id == record.formulaCase.selectedCandidateId
        } ?: throw IllegalStateException("No selected candidate to review")
        reviewImage(
            localId,
            profile,
            FormulaImage(record.image.copyOf(), "image/png", record.formulaCase.imageIdentity),
            record,
            candidate,
        )
    }

    private suspend fun recognizeImage(localId: String, profile: ProviderProfile, image: FormulaImage) {
        require(ProviderRole.RECOGNITION in profile.roles)
        val snapshot = repository.get(localId)
        val expectedRevision = snapshot.formulaCase.revision
        require(image.imageIdentity == snapshot.formulaCase.imageIdentity) { "Formula image changed" }
        withProviderPermit(profile) {
            val credential = credentials.get(profile.credentialRef)
                ?: throw IllegalStateException("Provider credential is missing")
            credential.useSecret { secret ->
                val adapter = providers.get(profile)
                val started = Instant.now()
                val output = adapter.recognize(RecognitionRequest(profile, secret, image))
                val completed = Instant.now()
                val run = run(profile, ProviderRole.RECOGNITION, started, completed, output.requestId, output.usage)
                repository.update(localId, expectedRevision) { current ->
                    workflow.appendModelCandidate(
                        current,
                        expectedRevision,
                        image.imageIdentity,
                        output.latex,
                        FormulaCandidateSource.RECOGNITION,
                        run,
                    )
                }
            }
        }
    }

    private suspend fun reviewImage(
        localId: String,
        profile: ProviderProfile,
        image: FormulaImage,
        snapshot: org.formulaforge.android.domain.ReviewRecord,
        candidate: org.formulaforge.android.domain.FormulaCandidate,
    ) {
        val expectedRevision = snapshot.formulaCase.revision
        withProviderPermit(profile) {
            val credential = credentials.get(profile.credentialRef)
                ?: throw IllegalStateException("Provider credential is missing")
            credential.useSecret { secret ->
                val adapter = providers.get(profile)
                val started = Instant.now()
                val output = adapter.review(ReviewRequest(profile, secret, image, candidate.latex))
                val completed = Instant.now()
                val run = run(profile, ProviderRole.REVIEW, started, completed, output.requestId, output.usage)
                repository.update(localId, expectedRevision) { current ->
                    if (output.decision == FormulaReviewDecision.REVISE) {
                        val revised = workflow.appendModelCandidate(
                            current,
                            expectedRevision,
                            image.imageIdentity,
                            requireNotNull(output.revisedLatex),
                            FormulaCandidateSource.MODEL_REVISION,
                            run,
                            candidate.id,
                        )
                        workflow.recordModelReview(
                            revised,
                            revised.revision,
                            image.imageIdentity,
                            candidate.id,
                            output.decision,
                            output.reason,
                            run,
                            revised.candidates.last().id,
                        )
                    } else {
                        workflow.recordModelReview(
                            current,
                            expectedRevision,
                            image.imageIdentity,
                            candidate.id,
                            output.decision,
                            output.reason,
                            run,
                        )
                    }
                }
            }
        }
    }

    private suspend fun <T> withProviderPermit(profile: ProviderProfile, block: suspend () -> T): T {
        val profilePermit = profilePermits.computeIfAbsent(profile.id) { Semaphore(profile.concurrencyLimit) }
        return globalPermits.withPermit { profilePermit.withPermit { block() } }
    }

    private fun run(
        profile: ProviderProfile,
        role: ProviderRole,
        started: Instant,
        completed: Instant,
        requestId: String?,
        usage: org.formulaforge.android.domain.FormulaTokenUsage?,
    ) = FormulaRun(
        adapterId = when (profile.adapterId) {
            org.formulaforge.android.domain.ProviderAdapterId.OPENAI_COMPATIBLE -> "openai-compatible"
            org.formulaforge.android.domain.ProviderAdapterId.ANTHROPIC -> "anthropic"
        },
        completedAt = completed.toString(),
        durationMs = completed.toEpochMilli() - started.toEpochMilli(),
        id = "run-${UUID.randomUUID()}",
        model = profile.model,
        profileId = profile.id,
        promptVersion = profile.promptVersion,
        providerRequestId = requestId?.takeIf { SAFE_REQUEST_ID.matches(it) },
        role = role,
        startedAt = started.toString(),
        usage = usage,
    )

    private companion object {
        val SAFE_REQUEST_ID = Regex("^[A-Za-z0-9._:/-]{1,200}$")
    }
}
