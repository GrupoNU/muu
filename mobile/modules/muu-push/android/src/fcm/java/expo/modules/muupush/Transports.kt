package expo.modules.muupush

import android.content.Context
import android.content.pm.PackageManager
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailability
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

internal val transport: Transport? = GoogleTransport

/**
 * Firebase, for one thing only: the name by which Google finds this phone, and what it brings
 * to it. It does not start with the app, nor asks for a name by itself (tools/withPush.js), and
 * nothing here measures anything.
 */
private object GoogleTransport : Transport {
  /** Made here and not by Firebase's own provider, that would do it each time the app starts. */
  @Synchronized
  private fun messaging(context: Context): FirebaseMessaging {
    val app = context.applicationContext
    if (FirebaseApp.getApps(app).isEmpty()) {
      val data = app.packageManager.getApplicationInfo(app.packageName, PackageManager.GET_META_DATA).metaData
      fun said(name: String) = data.getString("org.muu.push.$name").orEmpty()
      // The number looks like one, and the manifest would give it as one.
      val sender = said("sender").removePrefix("n")
      FirebaseApp.initializeApp(app, FirebaseOptions.Builder().setApplicationId(said("app")).setApiKey(said("key")).setProjectId(said("project")).setGcmSenderId(sender).build())
        .setDataCollectionDefaultEnabled(false)
    }
    return FirebaseMessaging.getInstance().apply { isAutoInitEnabled = false }
  }

  override fun obstacle(context: Context): String? =
    if (GoogleApiAvailability.getInstance().isGooglePlayServicesAvailable(context) == ConnectionResult.SUCCESS) null else "play-services"

  // Firebase would rather have its installation id used than this. The relay speaks of tokens
  // (docs/specs/L2-push.md §23), and Google goes on giving them.
  @Suppress("DEPRECATION")
  override fun token(context: Context, onEnd: (Result<String>) -> Unit) {
    messaging(context).token.addOnCompleteListener { task ->
      onEnd(if (task.isSuccessful) Result.success(task.result) else Result.failure(task.exception ?: IllegalStateException()))
    }
  }

  @Suppress("DEPRECATION")
  override fun forget(context: Context, onEnd: (Result<Unit>) -> Unit) {
    messaging(context).deleteToken().addOnCompleteListener { task ->
      onEnd(if (task.isSuccessful) Result.success(Unit) else Result.failure(task.exception ?: IllegalStateException()))
    }
  }
}

/** Google's own process hands it what arrived. What the sender could write in it is not looked at: only what was sealed. */
class GoogleService : FirebaseMessagingService() {
  override fun onMessageReceived(message: RemoteMessage) {
    Arrivals.take(this, message.data["v"], message.data["m"], message.originalPriority == RemoteMessage.PRIORITY_HIGH)
  }

  /** It kept a hundred for a phone that was off, and dropped them all. */
  override fun onDeletedMessages() = Push.of(this).notices.neutral()

  @Deprecated("Deprecated in Java")
  override fun onNewToken(token: String) {
    // The endpoints of before end somewhere else. With the app closed, the job does it.
    MuuPushModule.tell("onToken", emptyMap())
    LaterJob.schedule(this)
  }
}
