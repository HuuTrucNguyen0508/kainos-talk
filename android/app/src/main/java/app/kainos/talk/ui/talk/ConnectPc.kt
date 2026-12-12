package app.kainos.talk.ui.talk

import android.content.Intent
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import app.kainos.talk.sync.FoundPc
import app.kainos.talk.sync.PairingState
import app.kainos.talk.sync.SaveFolder
import app.kainos.talk.sync.SharedFolder
import app.kainos.talk.sync.SharedFolders
import app.kainos.talk.sync.SyncControl
import app.kainos.talk.sync.SyncStatus
import app.kainos.talk.ui.theme.SwitchboardShapes
import app.kainos.talk.ui.theme.sizes
import app.kainos.talk.ui.theme.spacing
import app.kainos.talk.ui.theme.switchboard

/**
 * Connect to PC, the app's home screen: pairs this phone with Kainos Talk on a computer so its
 * texts can be read and answered there. Lists PCs on the local network, shows the pairing code, and
 * once paired shows the connection and a way to forget the PC. [warning] sits under the header.
 */
@Composable
fun ConnectPcScreen(sync: SyncControl, appInfo: Intent, warning: @Composable () -> Unit = {}) {
    val status by sync.status.collectAsStateWithLifecycle()
    val found by sync.discovered.collectAsStateWithLifecycle()
    val pairing by sync.pairing.collectAsStateWithLifecycle()
    val c = MaterialTheme.switchboard
    val sp = MaterialTheme.spacing

    DisposableEffect(sync) {
        sync.startDiscovery()
        onDispose { sync.stopDiscovery() }
    }

    Scaffold(
        containerColor = c.surface,
        topBar = {
            TalkTopBar {
                AppMark(MaterialTheme.sizes.appMark, c.teal, c.onTeal)
                Text(
                    "Kainos Talk",
                    style = MaterialTheme.typography.headlineSmall,
                    color = c.ink,
                    modifier = Modifier.padding(start = sp.md).semantics { heading() },
                )
            }
        },
    ) { padding ->
        Column(
            Modifier
                .fillMaxSize()
                .padding(padding)
                .verticalScroll(rememberScrollState()),
        ) {
            warning()
            Column(
                Modifier.padding(start = sp.xxl, end = sp.xxl, top = sp.md, bottom = sp.xxl),
                verticalArrangement = Arrangement.spacedBy(sp.md),
            ) {
                val current = pairing
                when {
                    current is PairingState.Code -> CodePanel(
                        current.code,
                        confirmed = false,
                        onMatch = { sync.confirmCode(true) },
                        onCancel = { sync.confirmCode(false) },
                    )
                    current is PairingState.Confirmed -> CodePanel(current.code, confirmed = true, onMatch = {}, onCancel = { sync.confirmCode(false) })
                    current is PairingState.Connecting -> {
                        Text("Contacting ${current.name}…", style = MaterialTheme.typography.bodyLarge, color = c.soft)
                        LinkButton("Cancel", onClick = { sync.confirmCode(false) })
                    }
                    status !is SyncStatus.NotPaired -> PairedPanel(status, appInfo, onForget = sync::forget, onAccessChanged = sync::refreshInbox)
                    else -> {
                        Text(
                            "Connect to PC",
                            style = MaterialTheme.typography.headlineSmall,
                            color = c.ink,
                            modifier = Modifier.semantics { heading() },
                        )
                        Text(
                            "Put both devices on the same local network to pair. Open Texts in Kainos Talk on the computer, then choose it below.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = c.soft,
                        )
                        if (current is PairingState.Problem) Text(current.message, style = MaterialTheme.typography.bodyMedium, color = c.alert)
                        FoundList(found, onPick = sync::pair)
                        Text(
                            "Computer missing? Check that its firewall allows Kainos Talk on your local network.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = c.soft,
                            modifier = Modifier.padding(top = sp.md),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun FoundList(found: List<FoundPc>, onPick: (FoundPc) -> Unit) {
    val c = MaterialTheme.switchboard
    val sp = MaterialTheme.spacing
    val s = MaterialTheme.sizes
    if (found.isEmpty()) {
        Text("Looking for computers on this network…", style = MaterialTheme.typography.bodyMedium, color = c.soft)
        return
    }
    Column(Modifier.fillMaxWidth().clip(SwitchboardShapes.card).background(c.board)) {
        found.forEach { pc ->
            Row(
                Modifier
                    .fillMaxWidth()
                    .heightIn(min = s.rowMinHeight)
                    .clickable { onPick(pc) }
                    .semantics { contentDescription = "Connect to ${pc.name}" }
                    .padding(horizontal = sp.lg, vertical = sp.md),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f)) {
                    Text(pc.name, style = MaterialTheme.typography.titleMedium, color = c.ink)
                }
                Text("Connect", style = MaterialTheme.typography.labelLarge, color = c.teal)
            }
        }
    }
}

@Composable
private fun CodePanel(code: String, confirmed: Boolean, onMatch: () -> Unit, onCancel: () -> Unit) {
    val c = MaterialTheme.switchboard
    Text("Check the code", style = MaterialTheme.typography.headlineSmall, color = c.ink, modifier = Modifier.semantics { heading() })
    Text(
        if (confirmed) {
            "Now press Connect on the computer."
        } else {
            "Compare all six digits with the code on your computer. If they match, tap Codes match here and Connect on the computer."
        },
        style = MaterialTheme.typography.bodyLarge,
        color = c.ink,
    )
    Text(
        "${code.take(3)} ${code.drop(3)}",
        style = MaterialTheme.typography.displaySmall,
        fontWeight = FontWeight.Bold,
        color = c.ink,
        modifier = Modifier
            .padding(top = MaterialTheme.spacing.md)
            .semantics { contentDescription = "Code ${code.toList().joinToString(" ")}" },
    )
    if (!confirmed) BigButton("Codes match", onClick = onMatch, modifier = Modifier.padding(top = MaterialTheme.spacing.lg))
    LinkButton(if (confirmed) "Cancel" else "They don't match", onClick = onCancel)
}

@Composable
private fun PairedPanel(status: SyncStatus, appInfo: Intent, onForget: () -> Unit, onAccessChanged: () -> Unit) {
    val c = MaterialTheme.switchboard
    val sp = MaterialTheme.spacing
    val (name, state, help) = when (status) {
        is SyncStatus.Connected -> Triple(
            status.pcName,
            if (status.viaTailnet) "Connected over Tailscale" else "Connected on the local network",
            null,
        )
        is SyncStatus.Connecting -> Triple(status.pcName, "Connecting…", null)
        is SyncStatus.Offline -> Triple(
            status.pcName, "Offline, retrying…",
            "Open Kainos Talk on the computer. Check that both devices are on the same local network or Tailscale network.",
        )
        is SyncStatus.Mismatch -> Triple(
            status.pcName, "Update needed",
            "Update Kainos Talk on both devices. They’ll reconnect automatically.",
        )
        is SyncStatus.Refused -> Triple(
            status.pcName, "Pairing lost",
            "The computer no longer knows this phone. Forget this computer, then connect again.",
        )
        SyncStatus.NotPaired -> return
    }
    Column(
        Modifier.fillMaxWidth().clip(SwitchboardShapes.card).background(c.board)
            .padding(sp.lg).semantics(mergeDescendants = true) { heading() },
        verticalArrangement = Arrangement.spacedBy(sp.xs),
    ) {
        Text(name, style = MaterialTheme.typography.headlineSmall, color = c.ink)
        val connected = status is SyncStatus.Connected
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(sp.md)) {
            Box(Modifier.size(MaterialTheme.sizes.iconTiny).clip(SwitchboardShapes.lamp)
                .background(if (connected) c.teal else c.outline))
            Text(state, style = MaterialTheme.typography.titleSmall, color = if (connected) c.teal else c.ink)
        }
        if (help != null) Text(help, style = MaterialTheme.typography.bodyMedium, color = c.soft)
    }
    PhoneAccess(appInfo, onAccessChanged)
    Column {
        Text("Files", style = MaterialTheme.typography.titleLarge, color = c.ink, modifier = Modifier.semantics { heading() })
        SaveFolderChoice()
        HorizontalDivider(color = c.edge)
        SharedFoldersSection()
    }
    HorizontalDivider(color = c.edge)
    LinkButton("Forget this computer", onClick = onForget)
}

/**
 * Where files from the computer save: Downloads, or a folder picked with Android's folder picker.
 * A picked folder that is gone or no longer allowed falls back to Downloads, and says so.
 */
@Composable
private fun SaveFolderChoice() {
    val context = LocalContext.current
    val c = MaterialTheme.switchboard
    val folder = remember { SaveFolder(context) }
    var name by remember { mutableStateOf<String?>(null) }
    var lost by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    fun refresh() {
        name = folder.name()
        lost = name == null && folder.isLost()
    }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { refresh() }
    val pick = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) { tree ->
        if (tree != null) {
            failed = runCatching { folder.choose(tree) }.isFailure
            refresh()
        }
    }
    ControlRow("Files from the PC", name ?: "Downloads") {
        LinkButton(if (name != null) "Change folder" else "Choose folder", onClick = { pick.launch(null) })
    }
    if (failed || lost) {
        Text(
            if (failed) "Couldn’t change the save folder. Choose another folder."
            else "The selected folder is unavailable. Files will save to Downloads until you choose another folder.",
            style = MaterialTheme.typography.bodySmall,
            color = c.alert,
        )
    }
    if (name != null || lost) {
        LinkButton("Save to Downloads", onClick = {
            folder.useDownloads()
            failed = false
            refresh()
        })
    }
}

/**
 * Folders the user explicitly shares with the paired PC so it can browse and download their files.
 * Nothing is shared until a folder is added with Android's folder picker.
 */
@Composable
private fun SharedFoldersSection() {
    val context = LocalContext.current
    val c = MaterialTheme.switchboard
    val sp = MaterialTheme.spacing
    val s = MaterialTheme.sizes
    val store = remember { SharedFolders(context) }
    var folders by remember { mutableStateOf(emptyList<SharedFolder>()) }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { folders = store.list() }
    var addFailed by remember { mutableStateOf(false) }
    val pick = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) { tree ->
        if (tree != null) {
            addFailed = runCatching { store.add(tree) }.isFailure
            folders = store.list()
        }
    }
    ControlRow("Folders the PC can open", "Only folders you add here are shared.") {
        LinkButton("Add folder", onClick = { pick.launch(null) })
    }
    if (addFailed) {
        Text(
            "Couldn't add that folder. Try another folder.",
            style = MaterialTheme.typography.bodyMedium,
            color = c.alert,
        )
    }
    if (folders.isNotEmpty()) {
        Column(Modifier.fillMaxWidth().clip(SwitchboardShapes.card).background(c.board)) {
            folders.forEachIndexed { index, folder ->
                if (index > 0) HorizontalDivider(thickness = s.hairline, color = c.edge)
                Row(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(min = s.touch)
                        .padding(horizontal = sp.lg, vertical = sp.xs),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        folder.name,
                        style = MaterialTheme.typography.titleMedium,
                        color = c.ink,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f).padding(end = sp.md),
                    )
                    LinkButton(
                        "Remove",
                        onClick = {
                            store.remove(folder.rootId)
                            addFailed = false
                            folders = store.list()
                        },
                        modifier = Modifier.semantics { contentDescription = "Remove ${folder.name}" },
                    )
                }
            }
        }
    }
}
