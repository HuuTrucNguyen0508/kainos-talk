package app.kainos.talk.ui.talk

import android.Manifest.permission
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import app.kainos.talk.ui.theme.sizes
import app.kainos.talk.ui.theme.spacing
import app.kainos.talk.ui.theme.switchboard

internal enum class PermissionState(val label: String) {
    Allowed("Allowed"), Off("Off"), Limited("Limited")
}

private enum class Capability(val title: String, val detail: String, vararg val permissions: String) {
    Texts("Texts", "Read past texts and send SMS from this phone.", permission.READ_SMS, permission.SEND_SMS),
    Calls(
        "Calls", "See call history, answer, end and make calls. Use Bluetooth for audio.",
        permission.READ_PHONE_STATE, permission.READ_CALL_LOG, permission.ANSWER_PHONE_CALLS, permission.CALL_PHONE,
    ),
    Contacts("Contacts", "Search this phone’s contacts from the PC.", permission.READ_CONTACTS),
    Notifications("File notifications", "Tap to open a received file. Files save either way.", permission.POST_NOTIFICATIONS),
}

private fun Context.missingPermissions() = Capability.entries.associateWith { capability ->
    capability.permissions.filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
}

private fun Capability.description(needed: List<String>): String {
    if (needed.isEmpty()) return detail
    if (this == Capability.Texts) {
        return when {
            permission.READ_SMS !in needed -> "Past texts are visible. Allow sending SMS from this phone."
            permission.SEND_SMS !in needed -> "You can send SMS. Allow access to past texts."
            else -> "New texts come from notifications. Allow SMS for history and sending."
        }
    }
    if (this == Capability.Calls && needed.size < permissions.size) {
        val missing = buildList {
            if (permission.READ_PHONE_STATE in needed) add("see incoming calls")
            if (permission.READ_CALL_LOG in needed) add("view call history")
            if (permission.ANSWER_PHONE_CALLS in needed) add("answer and end calls")
            if (permission.CALL_PHONE in needed) add("make calls")
        }
        return "Allow access to ${missing.joinToString(", ")}."
    }
    return detail
}

/** Contacts can be granted independently, even when both texts and calls are already allowed. */
@Composable
internal fun PhoneAccess(appInfo: Intent, onAccessChanged: () -> Unit) {
    val context = LocalContext.current
    val c = MaterialTheme.switchboard
    val sp = MaterialTheme.spacing
    var missing by remember { mutableStateOf(context.missingPermissions()) }
    var denied by rememberSaveable { mutableStateOf<Capability?>(null) }
    var settingsUnavailable by remember { mutableStateOf(false) }

    fun refresh() {
        val current = context.missingPermissions()
        val changed = Capability.entries.any { it != Capability.Notifications && current[it] != missing[it] }
        missing = current
        if (current[denied].isNullOrEmpty()) denied = null
        if (changed) onAccessChanged()
    }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { refresh() }
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { result ->
        refresh()
        denied = Capability.entries.firstOrNull { capability ->
            missing.getValue(capability).any { it in result }
        }
    }

    Column {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(sp.md)) {
            Text(
                "Phone access", style = MaterialTheme.typography.titleLarge, color = c.ink,
                modifier = Modifier.weight(1f).semantics { heading() },
            )
            LinkButton("App info", onClick = {
                try {
                    context.startActivity(appInfo)
                } catch (_: ActivityNotFoundException) {
                    settingsUnavailable = true
                }
            })
        }
        if (settingsUnavailable) {
            Text("In Android Settings, open Apps and choose Kainos Talk.", style = MaterialTheme.typography.bodySmall, color = c.alert)
        }
        Capability.entries.forEach { capability ->
            val needed = missing.getValue(capability)
            val state = when (needed.size) {
                0 -> PermissionState.Allowed
                capability.permissions.size -> PermissionState.Off
                else -> PermissionState.Limited
            }
            HorizontalDivider(color = c.edge)
            ControlRow(capability.title, capability.description(needed), state) {
                if (needed.isNotEmpty()) {
                    FilledTonalButton(
                        onClick = { ask.launch(needed.toTypedArray()) },
                        modifier = Modifier.semantics { contentDescription = "Allow ${capability.title.lowercase()}" },
                    ) { Text("Allow") }
                }
            }
            if (denied == capability) {
                Text(
                    if (capability == Capability.Notifications) "To enable alerts, open App info, then Notifications."
                    else "To change access, open App info, then Permissions.",
                    style = MaterialTheme.typography.bodySmall,
                    color = c.ink,
                    modifier = Modifier.padding(bottom = sp.md),
                )
            }
        }
    }
}

/** Keep the action out of the text column when scaled type needs the full width. */
@Composable
internal fun ControlRow(title: String, detail: String, state: PermissionState? = null, action: @Composable () -> Unit) {
    val c = MaterialTheme.switchboard
    val sp = MaterialTheme.spacing
    val content = @Composable {
        Column(Modifier.semantics(mergeDescendants = true) { }) {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(sp.md)) {
                Text(title, style = MaterialTheme.typography.titleMedium, color = c.ink)
                if (state != null) {
                    Text(
                        state.label,
                        style = MaterialTheme.typography.titleSmall,
                        color = if (state == PermissionState.Allowed) c.teal else c.soft,
                    )
                }
            }
            Text(detail, style = MaterialTheme.typography.bodySmall, color = c.soft)
        }
    }
    val row = Modifier.fillMaxWidth().heightIn(min = MaterialTheme.sizes.rowMinHeight).padding(vertical = sp.md)
    if (LocalDensity.current.fontScale > 1.3f) {
        Column(row, verticalArrangement = Arrangement.spacedBy(sp.xs)) {
            content()
            action()
        }
    } else {
        Row(row, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(sp.md)) {
            Column(Modifier.weight(1f)) { content() }
            action()
        }
    }
}
