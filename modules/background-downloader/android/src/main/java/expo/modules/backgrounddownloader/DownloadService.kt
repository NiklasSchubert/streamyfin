package expo.modules.backgrounddownloader

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Binder
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.core.graphics.drawable.IconCompat

class DownloadService : Service() {
  private val TAG = "DownloadService"
  private val NOTIFICATION_ID = 1001
  private val CHANNEL_ID = "download_channel"

  private val WAKE_LOCK_TAG = "Streamyfin::DownloadWakeLock"

  private val binder = DownloadServiceBinder()
  private var activeDownloadCount = 0
  /** What the notification says before the module shows the first phase of a job. */
  private var startingTitle = ""
  private var startingText = ""
  private var shownJob: ShownJob? = null
  /** The user dismissed this task's notification: it is not asked into the status bar again. */
  private var promotionDeclinedTaskId: Int? = null
  private val foreground = ForegroundPromotion(
    promote = ::startForegroundSafely,
    demote = { ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE) }
  )
  private var wakeLock: PowerManager.WakeLock? = null

  private val dismissals = object : BroadcastReceiver() {
    override fun onReceive(context: Context?, intent: Intent?) {
      synchronized(this@DownloadService) {
        promotionDeclinedTaskId = shownJob?.taskId
      }
    }
  }

  private class ShownJob(
    val taskId: Int,
    val title: String,
    val link: String?,
    val presentation: NotificationPresentation
  )

  inner class DownloadServiceBinder : Binder() {
    fun getService(): DownloadService = this@DownloadService
  }

  companion object {
    private const val EXTRA_TITLE = "title"
    private const val EXTRA_TEXT = "text"
    private const val ACTION_DISMISSED = "expo.modules.backgrounddownloader.NOTIFICATION_DISMISSED"

    /** @param text what the notification says until the job's first phase is shown */
    fun startIntent(context: Context, title: String, text: String): Intent =
      Intent(context, DownloadService::class.java)
        .putExtra(EXTRA_TITLE, title)
        .putExtra(EXTRA_TEXT, text)
  }

  override fun onCreate() {
    super.onCreate()
    Log.d(TAG, "DownloadService created")
    createNotificationChannel()
    ContextCompat.registerReceiver(
      this,
      dismissals,
      IntentFilter(ACTION_DISMISSED),
      ContextCompat.RECEIVER_NOT_EXPORTED
    )

    // Held only while a download runs: the service outlives its downloads
    // (started + bound), so onDestroy would release far too late.
    wakeLock = getSystemService(PowerManager::class.java)
      ?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, WAKE_LOCK_TAG)
      ?.apply { setReferenceCounted(false) }
  }

  override fun onBind(intent: Intent?): IBinder {
    Log.d(TAG, "DownloadService bound")
    return binder
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    Log.d(TAG, "DownloadService started")
    synchronized(this) {
      intent?.getStringExtra(EXTRA_TITLE)?.let { startingTitle = it }
      intent?.getStringExtra(EXTRA_TEXT)?.let { startingText = it }
    }

    // Nothing may come before this, see ForegroundPromotion. Where the promotion is not
    // allowed (a dataSync service started from BOOT_COMPLETED on Android 15+)
    // startForeground() throws, and the system counts the start as answered before it does.
    // Guessing at that context from the uptime instead skipped the call for any download
    // started within ten minutes of a reboot, and stopping with the start unanswered is what
    // kills the process.
    if (!foreground.onStartCommand()) {
      stopSelf()
    }
    return START_STICKY
  }

  /**
   * Start foreground service safely with proper service type for Android 14+
   *
   * @return false when the system refused
   */
  private fun startForegroundSafely(): Boolean {
    return try {
      if (Build.VERSION.SDK_INT >= 34) {
        ServiceCompat.startForeground(
          this,
          NOTIFICATION_ID,
          createNotification(),
          ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
        )
      } else {
        startForeground(NOTIFICATION_ID, createNotification())
      }
      true
    } catch (e: Exception) {
      Log.e(TAG, "Failed to start foreground service", e)
      false
    }
  }

  override fun onDestroy() {
    releaseWakeLock()
    unregisterReceiver(dismissals)
    Log.d(TAG, "DownloadService destroyed")
    super.onDestroy()
  }

  private fun createNotificationChannel() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val channel = NotificationChannel(
        CHANNEL_ID,
        "Downloads",
        NotificationManager.IMPORTANCE_LOW
      ).apply {
        description = "Video download progress"
        setShowBadge(false)
      }

      val notificationManager = getSystemService(NotificationManager::class.java)
      notificationManager.createNotificationChannel(channel)
    }
  }

  /**
   * A Live Update on Android 16: a progress bar in parts, a chip in the status bar. Older versions
   * show the same as a plain progress notification, which NotificationCompat falls back to.
   */
  @Synchronized
  private fun createNotification(): Notification {
    val builder = NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(android.R.drawable.stat_sys_download)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setContentIntent(openIntent(shownJob?.link))
      .setDeleteIntent(dismissIntent())

    val job = shownJob
    if (job == null) {
      return builder
        .setContentTitle(startingTitle)
        .setContentText(startingText)
        .setProgress(0, 0, true)
        .build()
    }

    val presentation = job.presentation
    val tracker = if (presentation.paused) android.R.drawable.ic_media_pause else android.R.drawable.stat_sys_download
    val style = NotificationCompat.ProgressStyle()
      .setProgressSegments(presentation.segments.map { NotificationCompat.ProgressStyle.Segment(it) })
      .setProgress(presentation.progress)
      .setProgressIndeterminate(presentation.indeterminate)
      .setProgressTrackerIcon(IconCompat.createWithResource(this, tracker))
    builder
      .setContentTitle(job.title)
      .setContentText(presentation.text)
      .setSubText(presentation.subText)
      .setStyle(style)
    presentation.chip?.let { builder.setShortCriticalText(it) }
    presentation.countdownUntilMs?.let { until ->
      builder.setWhen(until).setShowWhen(true).setUsesChronometer(true).setChronometerCountDown(true)
    }
    val promotionAllowed = NotificationManagerCompat.from(this).canPostPromotedNotifications()
    if (promotionAllowed && promotionDeclinedTaskId != job.taskId) {
      builder.setRequestPromotedOngoing(true)
    }
    return builder.build()
  }

  /** Opens the downloads screen, or the app where the link is missing. */
  private fun openIntent(link: String?): PendingIntent? {
    val intent = link
      ?.let { Intent(Intent.ACTION_VIEW, Uri.parse(it)).setPackage(packageName) }
      ?: packageManager.getLaunchIntentForPackage(packageName)
      ?: return null
    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    return PendingIntent.getActivity(
      this,
      0,
      intent,
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
    )
  }

  private fun dismissIntent(): PendingIntent =
    PendingIntent.getBroadcast(
      this,
      0,
      Intent(ACTION_DISMISSED).setPackage(packageName),
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
    )

  /**
   * The module owns the task list and is the only source of truth for how many
   * downloads are running; the wake lock and the foreground notification follow
   * it. Synchronized because downloads start on the JS thread and finish on
   * OkHttp dispatcher threads.
   */
  @Synchronized
  fun syncActiveDownloads(count: Int) {
    activeDownloadCount = count
    Log.d(TAG, "Active downloads: $activeDownloadCount")
    if (activeDownloadCount > 0) acquireWakeLock() else releaseWakeLock()
    if (!foreground.onActiveDownloads(activeDownloadCount)) {
      stopSelf()
    }
  }

  private fun acquireWakeLock() {
    val lock = wakeLock ?: return
    if (!lock.isHeld) {
      // No timeout: downloads can run for hours, the count bounds this instead.
      lock.acquire()
      Log.d(TAG, "Wake lock acquired")
    }
  }

  private fun releaseWakeLock() {
    val lock = wakeLock ?: return
    if (lock.isHeld) {
      lock.release()
      Log.d(TAG, "Wake lock released")
    }
  }

  @Synchronized
  internal fun showJob(taskId: Int, title: String, link: String?, presentation: NotificationPresentation) {
    shownJob = ShownJob(taskId, title, link, presentation)
    getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, createNotification())
  }
}
