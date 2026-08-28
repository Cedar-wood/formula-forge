package org.formulaforge.android

import android.app.Application
import android.content.Intent
import android.net.Uri
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import java.util.UUID
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.formulaforge.android.domain.FormulaCaseWorkflow
import org.formulaforge.android.domain.InMemoryReviewRepository
import org.formulaforge.android.domain.NormalizedRect
import org.formulaforge.android.domain.ProviderAdapterId
import org.formulaforge.android.domain.ProviderProfile
import org.formulaforge.android.domain.ProviderRole
import org.formulaforge.android.domain.RecognitionSource
import org.formulaforge.android.domain.ReviewRecord
import org.formulaforge.android.domain.ZfigSourceReference
import org.formulaforge.android.provider.AndroidProviderProfileStore
import org.formulaforge.android.provider.AnthropicAdapter
import org.formulaforge.android.provider.FormulaProviderRegistry
import org.formulaforge.android.provider.OpenAiCompatibleAdapter
import org.formulaforge.android.provider.ProviderProfilePolicy
import org.formulaforge.android.provider.RecognitionCoordinator
import org.formulaforge.android.security.AndroidKeystoreCredentialStore
import org.formulaforge.android.security.useSecret
import org.formulaforge.android.source.AndroidFormulaSourceReader
import org.formulaforge.android.zfig.SecureZfigPackageCodec
import org.formulaforge.android.zfig.ZfigPurpose

class AndroidAppViewModel(application: Application) : AndroidViewModel(application) {
    private val resolver = application.contentResolver
    private val workflow = FormulaCaseWorkflow()
    private val repository = InMemoryReviewRepository()
    private val sourceReader = AndroidFormulaSourceReader(resolver)
    private val credentials = AndroidKeystoreCredentialStore(application)
    private val profileStore = AndroidProviderProfileStore(application)
    private val coordinator = RecognitionCoordinator(
        sourceReader,
        credentials,
        FormulaProviderRegistry(listOf(OpenAiCompatibleAdapter(), AnthropicAdapter())),
        repository,
        workflow,
    )
    private val zfig = SecureZfigPackageCodec(workflow)

    val records = repository.records
    private val mutableProfiles = MutableStateFlow(profileStore.list())
    val profiles = mutableProfiles.asStateFlow()
    private val mutableBusy = MutableStateFlow(false)
    val busy = mutableBusy.asStateFlow()
    private val mutableMessage = MutableStateFlow<String?>(null)
    val message = mutableMessage.asStateFlow()

    fun takeReadPermission(uri: Uri) {
        runCatching {
            resolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
    }

    fun addImage(uri: Uri) = launchAction {
        val image = sourceReader.read(RecognitionSource.Image(uri.toString()))
        addImageRecord(image.bytes, image.imageIdentity, 0, "image", listOf(0f, 0f, 1f, 1f))
        "图片已加入人工审核队列"
    }

    fun addPdfRegion(uri: Uri, pageIndex: Int, rect: NormalizedRect) = launchAction {
        val source = RecognitionSource.PdfRegion(uri.toString(), pageIndex, rect)
        val image = sourceReader.read(source)
        addImageRecord(
            image.bytes,
            image.imageIdentity,
            pageIndex,
            (pageIndex + 1).toString(),
            listOf(rect.left, rect.top, rect.right, rect.bottom),
        )
        "PDF 页区域已加入人工审核队列"
    }

    fun saveProfile(
        adapterId: ProviderAdapterId,
        displayName: String,
        endpoint: String,
        model: String,
        secret: CharArray,
    ) = launchAction {
        val profileId = "profile-${UUID.randomUUID()}"
        val profile = ProviderProfile(
            id = profileId,
            displayName = displayName.trim(),
            adapterId = adapterId,
            endpoint = endpoint.trim(),
            model = model.trim(),
            credentialRef = "credential-$profileId",
            roles = setOf(ProviderRole.RECOGNITION, ProviderRole.REVIEW),
        )
        try {
            ProviderProfilePolicy.validate(profile)
            credentials.put(profile.credentialRef, secret)
            val verified = credentials.get(profile.credentialRef)?.useSecret { stored ->
                stored.contentEquals(secret)
            } == true
            if (!verified) {
                credentials.delete(profile.credentialRef)
                throw IllegalStateException("无法验证安全凭证存储")
            }
            try {
                profileStore.save(profile)
            } catch (error: Exception) {
                credentials.delete(profile.credentialRef)
                throw error
            }
            mutableProfiles.value = profileStore.list()
        } finally {
            secret.fill('\u0000')
        }
        "模型配置已保存，密钥未写入普通偏好"
    }

    fun recognize(localId: String, profileId: String) = launchAction {
        coordinator.recognize(localId, requireProfile(profileId))
        "识别候选已加入人工队列"
    }

    fun modelReview(localId: String, profileId: String) = launchAction {
        coordinator.review(localId, requireProfile(profileId))
        "模型审核建议已记录，尚未人工批准"
    }

    fun approve(localId: String, latex: String) = launchAction {
        val record = repository.get(localId)
        repository.update(localId, record.formulaCase.revision) {
            workflow.saveHumanEditAndApprove(it, it.revision, it.imageIdentity, latex)
        }
        "已人工修订并批准"
    }

    fun reject(localId: String) = launchAction {
        val record = repository.get(localId)
        val selected = record.formulaCase.selectedCandidateId
            ?: throw IllegalStateException("当前没有可拒绝的候选")
        repository.update(localId, record.formulaCase.revision) {
            workflow.reject(it, it.revision, it.imageIdentity, selected)
        }
        "已人工拒绝候选"
    }

    fun importZfig(uri: Uri) = launchAction {
        val imported = withContext(Dispatchers.IO) {
            resolver.openInputStream(uri)?.use(zfig::decode)
                ?: throw IllegalStateException("无法打开 .zfig 文件")
        }
        imported.records.forEach { repository.add(it) }
        "已导入 ${imported.records.size} 条；冲突记录将并列保留供人工判断"
    }

    fun exportZfig(uri: Uri, purpose: ZfigPurpose) = launchAction {
        val snapshot = records.value
        withContext(Dispatchers.IO) {
            resolver.openOutputStream(uri, "rwt")?.use { zfig.export(snapshot, purpose, it) }
                ?: throw IllegalStateException("无法创建 .zfig 文件")
        }
        "已导出 ${snapshot.size} 条 ${purpose.wireValue} 记录"
    }

    fun clearMessage() {
        mutableMessage.value = null
    }

    private suspend fun addImageRecord(
        image: ByteArray,
        imageIdentity: String,
        pageIndex: Int,
        pageLabel: String,
        rect: List<Float>,
    ) {
        val resultId = "result-${UUID.randomUUID()}"
        repository.add(
            ReviewRecord(
                localId = UUID.randomUUID().toString(),
                formulaCase = workflow.newCase(resultId, imageIdentity),
                image = image,
                source = ZfigSourceReference(
                    id = "source-${UUID.randomUUID()}",
                    documentFingerprint = imageIdentity,
                    title = "Android imported source",
                ),
                pageIndex = pageIndex,
                pageLabel = pageLabel,
                rect = rect,
            ),
        )
    }

    private fun requireProfile(profileId: String): ProviderProfile =
        profiles.value.firstOrNull { it.id == profileId }
            ?: throw IllegalStateException("请先选择模型配置")

    private fun launchAction(block: suspend () -> String) {
        if (mutableBusy.value) return
        viewModelScope.launch {
            mutableBusy.value = true
            mutableMessage.value = null
            mutableMessage.value = try {
                block()
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                // Deliberately do not log exception objects: provider errors may contain host details.
                error.message?.take(300) ?: "操作失败"
            } finally {
                mutableBusy.value = false
            }
        }
    }
}
