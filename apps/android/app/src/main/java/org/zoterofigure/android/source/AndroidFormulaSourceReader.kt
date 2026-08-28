package org.formulaforge.android.source

import android.content.ContentResolver
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.pdf.PdfRenderer
import android.net.Uri
import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.formulaforge.android.domain.FormulaImage
import org.formulaforge.android.domain.RecognitionSource

interface FormulaSourceReader {
    suspend fun read(source: RecognitionSource): FormulaImage
}

class AndroidFormulaSourceReader(
    private val resolver: ContentResolver,
) : FormulaSourceReader {
    override suspend fun read(source: RecognitionSource): FormulaImage = withContext(Dispatchers.IO) {
        when (source) {
            is RecognitionSource.Image -> readImage(Uri.parse(source.persistedUri))
            is RecognitionSource.PdfRegion -> readPdfRegion(Uri.parse(source.persistedUri), source)
        }
    }

    private fun readImage(uri: Uri): FormulaImage {
        enforceSourceSize(uri)
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        resolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, bounds) }
            ?: throw SourceReadException("Cannot open the selected image")
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0 || bounds.outWidth > MAX_SOURCE_DIMENSION || bounds.outHeight > MAX_SOURCE_DIMENSION) {
            throw SourceReadException("Selected image dimensions are unsupported")
        }
        var sample = 1
        while (bounds.outWidth / sample > MAX_OUTPUT_DIMENSION || bounds.outHeight / sample > MAX_OUTPUT_DIMENSION) {
            sample *= 2
        }
        val options = BitmapFactory.Options().apply { inSampleSize = sample }
        val bitmap = resolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, options) }
            ?: throw SourceReadException("Cannot decode the selected image")
        return bitmap.useAsFormulaImage()
    }

    private fun readPdfRegion(uri: Uri, source: RecognitionSource.PdfRegion): FormulaImage {
        enforceSourceSize(uri)
        val descriptor = resolver.openFileDescriptor(uri, "r")
            ?: throw SourceReadException("Cannot open the selected PDF")
        descriptor.use { file ->
            PdfRenderer(file).use { renderer ->
                if (source.pageIndex !in 0 until renderer.pageCount) {
                    throw SourceReadException("PDF page is outside the document")
                }
                renderer.openPage(source.pageIndex).use { page ->
                    val region = source.region
                    val cropWidth = page.width * (region.right - region.left)
                    val cropHeight = page.height * (region.bottom - region.top)
                    val scale = minOf(3f, MAX_OUTPUT_DIMENSION / maxOf(cropWidth, cropHeight)).coerceAtLeast(1f)
                    val outputWidth = (cropWidth * scale).toInt().coerceIn(1, MAX_OUTPUT_DIMENSION)
                    val outputHeight = (cropHeight * scale).toInt().coerceIn(1, MAX_OUTPUT_DIMENSION)
                    val bitmap = Bitmap.createBitmap(outputWidth, outputHeight, Bitmap.Config.ARGB_8888)
                    bitmap.eraseColor(Color.WHITE)
                    val matrix = Matrix().apply {
                        setScale(scale, scale)
                        postTranslate(-page.width * region.left * scale, -page.height * region.top * scale)
                    }
                    page.render(bitmap, null, matrix, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                    return bitmap.useAsFormulaImage()
                }
            }
        }
    }

    private fun Bitmap.useAsFormulaImage(): FormulaImage = try {
        val output = ByteArrayOutputStream()
        if (!compress(Bitmap.CompressFormat.PNG, 100, output)) {
            throw SourceReadException("Cannot encode formula image")
        }
        val bytes = output.toByteArray()
        if (bytes.size > MAX_ENCODED_BYTES) throw SourceReadException("Formula image exceeds the size limit")
        FormulaImage(bytes, "image/png", sha256(bytes))
    } finally {
        recycle()
    }

    private fun enforceSourceSize(uri: Uri) {
        resolver.openAssetFileDescriptor(uri, "r")?.use { descriptor ->
            if (descriptor.length > MAX_SOURCE_BYTES) throw SourceReadException("Selected source exceeds the size limit")
        }
    }

    private fun sha256(bytes: ByteArray): String = MessageDigest.getInstance("SHA-256")
        .digest(bytes)
        .joinToString("") { "%02x".format(it) }

    private companion object {
        const val MAX_SOURCE_BYTES = 250L * 1024L * 1024L
        const val MAX_ENCODED_BYTES = 20 * 1024 * 1024
        const val MAX_SOURCE_DIMENSION = 20_000
        const val MAX_OUTPUT_DIMENSION = 4_096
    }
}

class SourceReadException(message: String) : Exception(message)
