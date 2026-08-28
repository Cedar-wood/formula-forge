# Formula Forge

Extrae figuras, tablas y fórmulas de archivos PDF en Zotero.

[English](../README.md) | [简体中文](README.zh-CN.md) | [Italiano](README.it-IT.md) | [Русский](README.ru-RU.md) | [日本語](README.ja-JP.md) | [Español](README.es-ES.md)

Formula Forge detecta figuras, tablas, fórmulas aisladas, leyendas y notas al pie de tabla. La lectura, el renderizado y la detección de la estructura del PDF se realizan localmente con el modelo incluido en el plugin.

## Funciones

- Analiza archivos PDF localmente, sin subir páginas ni descargar un modelo durante la ejecución.
- Muestra los resultados en un panel del Reader con filtros de tipo combinables que ocultan los tipos no disponibles y con el progreso del análisis.
- Permite copiar, guardar o fijar imágenes; editar leyendas o corregir recortes en un diálogo adaptado a la página del PDF; abrir la página del PDF; añadir a una nota o eliminar el resultado.
- Reúne resultados de varios documentos en **Formula Forge Library**, con filtros por documento, año, categoría, tipo y leyenda. Permite alternar entre las vistas en cascada y por columnas de documentos recordando la selección; en las columnas los resultados conservan el orden estable de página y se muestran en filas comparativas alineadas con nombre opcional. Arrastra los encabezados para reordenar las columnas y las tarjetas dentro de un documento para reorganizar las filas, o haz clic con el botón derecho en una imagen para añadirla a un grupo comparativo. Cuando un documento aporta varias imágenes a un grupo, la celda muestra una imagen principal y miniaturas a la izquierda; selecciona una miniatura para convertirla en principal. Disuelve un grupo para eliminar su fila comparativa y usa el control de escala de la barra de herramientas para cambiar el tamaño de todas las vistas previas.
- Analiza por lotes elementos de la biblioteca o adjuntos PDF y, opcionalmente, crea notas o anotaciones de Zotero.
- Traduce leyendas cuando Zotero PDF Translate está instalado.
- Reconoce LaTeX opcionalmente con perfiles BYOK OpenAI-compatible o Anthropic. Cada reconocimiento independiente añade un candidato distinto; la revisión del modelo solo puede aceptar, rechazar, abstenerse o sugerir una corrección, y la aprobación final siempre es humana. KaTeX y CodeMirror ofrecen previsualización y edición locales.
- Crea notas de Zotero con imágenes PNG incrustadas que enlazan al PDF de origen.
- Opcionalmente duplica los resultados locales como anotaciones de imagen de Zotero para sincronización e interoperabilidad.
- Interfaz en inglés, chino simplificado, italiano y ruso.

## Requisitos

- Zotero 10.
- El XPI local de Formula Forge en `build/formula-forge.xpi`.
- Solo para OCR de fórmulas: conexión de red, un endpoint de modelo compatible y una clave API propia del proveedor (BYOK).

No se necesitan Java ni `pdffigures2.jar`.

## Instalación

1. Ejecuta `npm run build` en la raíz del repositorio y localiza `build/formula-forge.xpi`.
2. En Zotero abre `Herramientas > Plugins`, elige instalar desde un archivo y selecciona el XPI.
3. Reinicia Zotero si se solicita.

Formula Forge no tiene actualmente un canal de actualización automática. Zotero 10 exige un `update_url` en el manifiesto de instalación, por lo que el XPI usa el marcador reservado y no enrutable `https://formula-forge.invalid/update.json`; allí no se publica ningún manifiesto de actualización. Instala manualmente cada nueva compilación después de revisar el código fuente y conservar una copia de los datos locales.

## Puntos de entrada

- **Reader PDF:** Abre un PDF, selecciona el icono de Formula Forge en la barra lateral izquierda y elige analizar figuras, tablas y fórmulas.
- **Biblioteca de figuras:** Abre `Tools > Formula Forge Library` para explorar resultados de varios documentos. Haz doble clic en una tarjeta para abrir el PDF de origen.
- **Procesamiento por lotes:** Selecciona elementos de la biblioteca o adjuntos PDF, haz clic con el botón derecho y abre `Formula Forge >` para analizar, añadir resultados a notas o crear anotaciones.
- **Formula Review:** Abre `Tools > Formula Review` para filtrar casos pendientes, que necesitan corrección, aprobados, rechazados o caducados; compara candidatos, edita LaTeX y guarda una aprobación o un rechazo humano.
- **Preferencias:** Abre el panel de preferencias de Formula Forge para gestionar el modelo integrado, la sincronización de anotaciones y los perfiles OpenAI-compatible o Anthropic, o para abrir directamente la Biblioteca de figuras. Usa **Convertir fórmulas existentes** para reconocer fórmulas sin caché en todas las bibliotecas.

## Privacidad

El análisis, el renderizado, la detección de la estructura y el almacenamiento de resultados permanecen en el equipo. Los resultados locales no usan Zotero Sync salvo que se active la duplicación como anotaciones.

El OCR de fórmulas es opcional. La validación del perfil y los trabajos de fórmulas contactan el endpoint configurado; el reconocimiento envía recortes PNG, nunca páginas PDF completas, y la revisión del modelo también envía el candidato seleccionado. Los perfiles solo guardan un `credentialRef`, no la clave. El plugin usa el almacén seguro de Zotero únicamente si supera una prueba real de escritura y lectura; en caso contrario conserva la clave en memoria durante la sesión y hay que introducirla tras reiniciar. Formula Forge usa la rama de preferencias `extensions.zotero.formulaforge`, el directorio de resultados `formula-forge/results` y un espacio de credenciales independientes; no lee ni migra automáticamente la configuración del complemento original. El proveedor puede aplicar cargos.

## Documentación

- [Arquitectura](ARCHITECTURE.md)
- [Licencia AGPL-3.0-or-later](../LICENSE)
