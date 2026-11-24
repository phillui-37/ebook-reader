import java.io.ByteArrayOutputStream
import java.io.File
import org.apache.tools.ant.taskdefs.condition.Os
import org.gradle.api.DefaultTask
import org.gradle.api.GradleException
import org.gradle.api.logging.LogLevel
import org.gradle.api.tasks.Input
import org.gradle.api.tasks.TaskAction
import javax.inject.Inject
import org.gradle.process.ExecOperations

abstract class BuildTask : DefaultTask() {
    @get:Inject
    abstract val execOperations: ExecOperations

    @Input
    var rootDirRel: String? = null
    @Input
    var projectDir: String? = null
    @Input
    var target: String? = null
    @Input
    var release: Boolean? = null

    private fun rustTripleAndAbi(targetName: String): Pair<String, String> = when (targetName) {
        "aarch64" -> "aarch64-linux-android" to "arm64-v8a"
        "armv7" -> "armv7-linux-androideabi" to "armeabi-v7a"
        "i686" -> "i686-linux-android" to "x86"
        "x86_64" -> "x86_64-linux-android" to "x86_64"
        else -> throw GradleException("Unsupported target: $targetName")
    }

    @TaskAction
    fun assemble() {
        val candidates = if (Os.isFamily(Os.FAMILY_WINDOWS)) {
            listOf("npm.cmd", "npm.exe", "npm")
        } else {
            listOf("npm")
        }

        var lastException: Exception? = null
        var combinedErr = ""
        for (candidate in candidates) {
            val errBuf = ByteArrayOutputStream()
            try {
                runTauriCli(candidate, errBuf)
                return
            } catch (e: Exception) {
                lastException = e
                val text = errBuf.toString(Charsets.UTF_8)
                if (text.isNotBlank()) {
                    combinedErr += "\n$text"
                }
                if (Os.isFamily(Os.FAMILY_WINDOWS) &&
                    text.contains("symbolic link", ignoreCase = true) &&
                    copyBuiltSoFallback()
                ) {
                    return
                }
            }
        }
        if (combinedErr.isNotBlank()) {
            logger.error(combinedErr)
        }
        throw lastException ?: GradleException("Failed to execute tauri android build")
    }

    private fun copyBuiltSoFallback(): Boolean {
        val rootRel = rootDirRel ?: return false
        val proj = projectDir ?: return false
        val targetName = target ?: return false
        val isRelease = release ?: false
        val (triple, abi) = rustTripleAndAbi(targetName)
        val profileDir = if (isRelease) "release" else "debug"
        val srcTauriDir = File(proj, rootRel).canonicalFile
        val builtSo = File(srcTauriDir, "target/$triple/$profileDir/libyean_reader_lib.so")
        if (!builtSo.isFile) {
            return false
        }
        val destFile = File(proj, "src/main/jniLibs/$abi/libyean_reader_lib.so")
        destFile.parentFile.mkdirs()
        builtSo.copyTo(destFile, overwrite = true)
        logger.lifecycle("Copied ${builtSo.absolutePath} -> ${destFile.absolutePath} (Windows non-symlink fallback)")
        return true
    }

    private fun runTauriCli(executable: String, errBuf: ByteArrayOutputStream) {
        val rootDirRel = rootDirRel ?: throw GradleException("rootDirRel cannot be null")
        val target = target ?: throw GradleException("target cannot be null")
        val release = release ?: throw GradleException("release cannot be null")
        val args = listOf("run", "--", "tauri", "android", "android-studio-script")

        execOperations.exec {
            workingDir(File(projectDir, rootDirRel))
            executable(executable)
            args(args)
            errorOutput = errBuf
            if (logger.isEnabled(LogLevel.DEBUG)) {
                args("-vv")
            } else if (logger.isEnabled(LogLevel.INFO)) {
                args("-v")
            }
            if (release) {
                args("--release")
            }
            args(listOf("--target", target))
        }.assertNormalExitValue()
    }
}
