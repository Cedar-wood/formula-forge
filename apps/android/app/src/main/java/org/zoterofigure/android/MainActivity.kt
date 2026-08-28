package org.formulaforge.android

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Slider
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import android.graphics.BitmapFactory
import android.net.Uri
import org.formulaforge.android.domain.FormulaCaseStatus
import org.formulaforge.android.domain.NormalizedRect
import org.formulaforge.android.domain.ProviderAdapterId
import org.formulaforge.android.domain.ProviderProfile
import org.formulaforge.android.domain.ReviewRecord
import org.formulaforge.android.zfig.ZfigPurpose

class MainActivity : ComponentActivity() {
    private val viewModel: AndroidAppViewModel by viewModels()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent { MaterialTheme { AndroidReviewApp(viewModel) } }
    }
}

private enum class AppPage { REVIEW, PROVIDERS }
private enum class QueueFilter { PENDING, APPROVED, REJECTED, ALL }

@Composable
private fun AndroidReviewApp(viewModel: AndroidAppViewModel) {
    val records by viewModel.records.collectAsStateWithLifecycle()
    val profiles by viewModel.profiles.collectAsStateWithLifecycle()
    val busy by viewModel.busy.collectAsStateWithLifecycle()
    val message by viewModel.message.collectAsStateWithLifecycle()
    val snackbar = remember { SnackbarHostState() }
    var page by remember { mutableStateOf(AppPage.REVIEW) }
    var pdfUri by remember { mutableStateOf<Uri?>(null) }
    var exportPurpose by remember { mutableStateOf(ZfigPurpose.REVIEW_TASK) }

    val imagePicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        uri?.let { viewModel.takeReadPermission(it); viewModel.addImage(it) }
    }
    val pdfPicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        uri?.let { viewModel.takeReadPermission(it); pdfUri = it }
    }
    val zfigPicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        uri?.let { viewModel.takeReadPermission(it); viewModel.importZfig(it) }
    }
    val zfigWriter = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/zip")) { uri ->
        uri?.let { viewModel.exportZfig(it, exportPurpose) }
    }
    LaunchedEffect(message) {
        message?.let { snackbar.showSnackbar(it); viewModel.clearMessage() }
    }

    Scaffold(snackbarHost = { SnackbarHost(snackbar) }) { padding ->
        Column(Modifier.fillMaxSize().padding(padding).padding(12.dp)) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                AppPage.entries.forEach { value ->
                    FilterChip(
                        selected = page == value,
                        onClick = { page = value },
                        label = { Text(if (value == AppPage.REVIEW) "人工审核" else "模型配置") },
                    )
                }
            }
            Spacer(Modifier.height(12.dp))
            if (page == AppPage.PROVIDERS) {
                ProviderEditor(profiles, busy, viewModel::saveProfile)
            } else {
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Button(enabled = !busy, onClick = { imagePicker.launch(arrayOf("image/*")) }) { Text("导入图片") }
                    Button(enabled = !busy, onClick = { pdfPicker.launch(arrayOf("application/pdf")) }) { Text("PDF 区域") }
                    OutlinedButton(enabled = !busy, onClick = { zfigPicker.launch(arrayOf("application/zip", "application/octet-stream")) }) { Text("导入 .zfig") }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.padding(top = 6.dp)) {
                    OutlinedButton(enabled = !busy && records.isNotEmpty(), onClick = {
                        exportPurpose = ZfigPurpose.REVIEW_TASK
                        zfigWriter.launch("review-task.zfig")
                    }) { Text("导出审阅包") }
                    OutlinedButton(enabled = !busy && records.isNotEmpty(), onClick = {
                        exportPurpose = ZfigPurpose.FINAL_RESULTS
                        zfigWriter.launch("final-results.zfig")
                    }) { Text("导出正式结果") }
                }
                pdfUri?.let { uri ->
                    PdfRegionControls(
                        onCancel = { pdfUri = null },
                        onConfirm = { pageIndex, rect ->
                            viewModel.addPdfRegion(uri, pageIndex, rect)
                            pdfUri = null
                        },
                    )
                }
                ReviewQueue(records, profiles, busy, viewModel)
            }
        }
    }
}

@Composable
private fun PdfRegionControls(onCancel: () -> Unit, onConfirm: (Int, NormalizedRect) -> Unit) {
    var page by remember { mutableIntStateOf(1) }
    var left by remember { mutableFloatStateOf(0.1f) }
    var top by remember { mutableFloatStateOf(0.1f) }
    var right by remember { mutableFloatStateOf(0.9f) }
    var bottom by remember { mutableFloatStateOf(0.9f) }
    Surface(tonalElevation = 2.dp, modifier = Modifier.fillMaxWidth().padding(top = 10.dp)) {
        Column(Modifier.padding(10.dp)) {
            Text("PDF 页区域（归一化坐标）", style = MaterialTheme.typography.titleSmall)
            OutlinedTextField("$page", { page = it.toIntOrNull()?.coerceAtLeast(1) ?: page }, label = { Text("页码") })
            Text("左 ${"%.2f".format(left)}"); Slider(left, { left = it.coerceAtMost(right - 0.01f) })
            Text("上 ${"%.2f".format(top)}"); Slider(top, { top = it.coerceAtMost(bottom - 0.01f) })
            Text("右 ${"%.2f".format(right)}"); Slider(right, { right = it.coerceAtLeast(left + 0.01f) })
            Text("下 ${"%.2f".format(bottom)}"); Slider(bottom, { bottom = it.coerceAtLeast(top + 0.01f) })
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(onClick = { onConfirm(page - 1, NormalizedRect(left, top, right, bottom)) }) { Text("裁取并加入队列") }
                OutlinedButton(onClick = onCancel) { Text("取消") }
            }
        }
    }
}

@Composable
private fun ProviderEditor(
    profiles: List<ProviderProfile>,
    busy: Boolean,
    onSave: (ProviderAdapterId, String, String, String, CharArray) -> Unit,
) {
    var adapter by remember { mutableStateOf(ProviderAdapterId.OPENAI_COMPATIBLE) }
    var name by remember { mutableStateOf("") }
    var endpoint by remember { mutableStateOf("") }
    var model by remember { mutableStateOf("") }
    var apiKey by remember { mutableStateOf("") }
    LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        item {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                FilterChip(adapter == ProviderAdapterId.OPENAI_COMPATIBLE, { adapter = ProviderAdapterId.OPENAI_COMPATIBLE }, { Text("OpenAI-compatible") })
                FilterChip(adapter == ProviderAdapterId.ANTHROPIC, { adapter = ProviderAdapterId.ANTHROPIC }, { Text("Anthropic") })
            }
            OutlinedTextField(name, { name = it }, label = { Text("显示名称") }, modifier = Modifier.fillMaxWidth())
            OutlinedTextField(endpoint, { endpoint = it }, label = { Text("完整 HTTPS endpoint") }, modifier = Modifier.fillMaxWidth())
            OutlinedTextField(model, { model = it }, label = { Text("模型 ID") }, modifier = Modifier.fillMaxWidth())
            OutlinedTextField(
                apiKey,
                { apiKey = it },
                label = { Text("API 密钥（仅写入 Keystore）") },
                visualTransformation = PasswordVisualTransformation(),
                modifier = Modifier.fillMaxWidth(),
            )
            Button(enabled = !busy && apiKey.isNotBlank(), onClick = {
                onSave(adapter, name, endpoint, model, apiKey.toCharArray())
                apiKey = ""
            }) { Text("保存配置") }
        }
        items(profiles, key = ProviderProfile::id) { profile ->
            Text("${profile.displayName} · ${profile.adapterId} · ${profile.model}")
        }
    }
}

@Composable
private fun ReviewQueue(
    records: List<ReviewRecord>,
    profiles: List<ProviderProfile>,
    busy: Boolean,
    viewModel: AndroidAppViewModel,
) {
    var filter by remember { mutableStateOf(QueueFilter.PENDING) }
    var profileId by remember(profiles) { mutableStateOf(profiles.firstOrNull()?.id.orEmpty()) }
    val filtered = records.filter { record ->
        when (filter) {
            QueueFilter.PENDING -> record.formulaCase.status in setOf(FormulaCaseStatus.UNRECOGNIZED, FormulaCaseStatus.PROVISIONAL, FormulaCaseStatus.NEEDS_HUMAN, FormulaCaseStatus.STALE)
            QueueFilter.APPROVED -> record.formulaCase.status == FormulaCaseStatus.APPROVED
            QueueFilter.REJECTED -> record.formulaCase.status == FormulaCaseStatus.REJECTED
            QueueFilter.ALL -> true
        }
    }
    Row(horizontalArrangement = Arrangement.spacedBy(4.dp), modifier = Modifier.padding(vertical = 8.dp)) {
        QueueFilter.entries.forEach { value ->
            FilterChip(filter == value, { filter = value }, { Text(value.name.lowercase()) })
        }
    }
    if (profiles.isNotEmpty()) {
        Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            profiles.forEach { profile ->
                FilterChip(profileId == profile.id, { profileId = profile.id }, { Text(profile.displayName) })
            }
        }
    } else {
        Text("尚未配置模型；仍可导入、编辑、人工批准和导出审阅包。")
    }
    Text("提示：独立识别和模型审核会把当前公式截图发送给所选第三方服务；每次都需手动触发。")
    LazyColumn(verticalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.padding(top = 8.dp)) {
        items(filtered, key = ReviewRecord::localId) { record ->
            ReviewCard(record, profileId, busy, viewModel)
        }
    }
}

@Composable
private fun ReviewCard(
    record: ReviewRecord,
    profileId: String,
    busy: Boolean,
    viewModel: AndroidAppViewModel,
) {
    val selected = record.formulaCase.candidates.firstOrNull { it.id == record.formulaCase.selectedCandidateId }
    var latex by remember(record.formulaCase.revision) { mutableStateOf(selected?.latex.orEmpty()) }
    val clipboard = LocalClipboardManager.current
    Surface(tonalElevation = 2.dp, modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.padding(10.dp)) {
            BitmapFactory.decodeByteArray(record.image, 0, record.image.size)?.let { bitmap ->
                Image(bitmap.asImageBitmap(), "公式截图", Modifier.fillMaxWidth().height(140.dp), contentScale = ContentScale.Fit)
            }
            Text("第 ${record.pageLabel} 页 · ${record.formulaCase.status} · revision ${record.formulaCase.revision}")
            if (record.formulaCase.candidates.size > 1) {
                Text("候选历史（点选后仍需保存并人工批准）", style = MaterialTheme.typography.labelLarge)
                record.formulaCase.candidates.takeLast(6).reversed().forEach { candidate ->
                    val run = record.formulaCase.runs.firstOrNull { it.id == candidate.runId }
                    OutlinedButton(onClick = { latex = candidate.latex }, modifier = Modifier.fillMaxWidth()) {
                        Text("${candidate.source}${run?.let { " · ${it.adapterId}/${it.model}" }.orEmpty()} · ${candidate.latex.take(80)}")
                    }
                }
            }
            OutlinedTextField(latex, { latex = it }, label = { Text("LaTeX 候选") }, modifier = Modifier.fillMaxWidth())
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.padding(top = 6.dp)) {
                Button(enabled = !busy && latex.isNotBlank(), onClick = { viewModel.approve(record.localId, latex) }) { Text("保存并批准") }
                OutlinedButton(enabled = !busy && selected != null, onClick = { viewModel.reject(record.localId) }) { Text("拒绝") }
                OutlinedButton(enabled = selected != null, onClick = {
                    clipboard.setText(AnnotatedString(selected?.latex.orEmpty()))
                    if (record.formulaCase.status != FormulaCaseStatus.APPROVED) {
                        // Visible status and this button label keep unapproved copying explicit.
                    }
                }) { Text(if (record.formulaCase.status == FormulaCaseStatus.APPROVED) "复制" else "复制（未审核）") }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.padding(top = 6.dp)) {
                OutlinedButton(enabled = !busy && profileId.isNotBlank(), onClick = { viewModel.recognize(record.localId, profileId) }) { Text("独立识别") }
                OutlinedButton(enabled = !busy && profileId.isNotBlank() && selected != null, onClick = { viewModel.modelReview(record.localId, profileId) }) { Text("模型审核") }
            }
        }
    }
}
