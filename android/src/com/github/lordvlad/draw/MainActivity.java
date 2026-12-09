package com.github.lordvlad.draw;

import android.app.Activity;
import android.content.ClipData;
import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Environment;
import android.os.ParcelFileDescriptor;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.widget.Toast;
import android.os.Build;
import android.os.Bundle;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.ValueCallback;
import android.webkit.WebViewClient;
import java.io.IOException;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;

/**
 * Minimal WebView shell around the bundled web app (assets/).
 * The assets are served from a fake https origin instead of file:// so the page can use IndexedDB/localStorage,
 * read canvas pixels and fetch its own files like it does on the web.
 * The page sees window.AndroidBridge: isApp(), setKeepScreenOn(bool), vibrate(ms), openUrl(kofiUrl),
 * saveImage(base64Png, name) → Pictures/Malen, shareImage(base64Png, name) → system share sheet.
 */
public class MainActivity extends Activity {
    private static final String HOST = "appassets.malen.local";
    private static final int REQ_FILE = 71;
    private ValueCallback<Uri[]> fileCallback;
    /** Hide status and navigation bars (kids' games, drawing apps...). */
    private static final boolean IMMERSIVE = true;
    /** Touch-heavy apps (drawing, games): no long-press selection/haptics and no pinch-zoom of the page. */
    private static final boolean KIOSK_TOUCH = true;
    private WebView web;
    /** Picture waiting for the storage permission (Android 8/9 only). */
    private byte[] pendingPng;
    private String pendingName;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        web = new WebView(this);
        web.setLayoutParams(new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        web.setBackgroundColor(android.graphics.Color.parseColor("#f6f6f3"));
        if (KIOSK_TOUCH) {
            web.setLongClickable(false);
            web.setOnLongClickListener(new View.OnLongClickListener() {
                @Override public boolean onLongClick(View v) { return true; }
            });
            web.setHapticFeedbackEnabled(false);
        }
        setContentView(web);
        // Targeting API 35+ makes Android draw edge-to-edge: keep the page out from under the status/navigation bars and the cutout.
        // Not needed when the bars are hidden (IMMERSIVE): the page then fills the screen, as before.
        if (!IMMERSIVE && Build.VERSION.SDK_INT >= 35 && getApplicationInfo().targetSdkVersion >= 35) {
            web.setOnApplyWindowInsetsListener(new View.OnApplyWindowInsetsListener() {
                @Override public WindowInsets onApplyWindowInsets(View v, WindowInsets insets) {
                    android.graphics.Insets i = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                    v.setPadding(i.left, i.top, i.right, i.bottom);
                    return WindowInsets.CONSUMED;
                }
            });
        }

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMediaPlaybackRequiresUserGesture(false);
        if (KIOSK_TOUCH) { s.setSupportZoom(false); s.setBuiltInZoomControls(false); }
        s.setUserAgentString(s.getUserAgentString() + " malenApp/1.0");

        // <input type=file> (template upload) does nothing in a WebView unless the app opens the system file picker itself.
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = callback;
                try {
                    startActivityForResult(params.createIntent(), REQ_FILE);
                } catch (Exception e) {
                    fileCallback = null;
                    return false;
                }
                return true;
            }
        });
        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
                Uri u = req.getUrl();
                if (!HOST.equals(u.getHost())) return null;
                String path = u.getPath() == null || u.getPath().equals("/") ? "index.html" : u.getPath().substring(1);
                try {
                    InputStream in = getAssets().open(path);
                    return new WebResourceResponse(mime(path), isText(path) ? "utf-8" : null, in);
                } catch (IOException e) {
                    return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", new java.util.HashMap<String, String>(), null);
                }
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                return !HOST.equals(req.getUrl().getHost());  // never navigate away from the app
            }
        });

        web.addJavascriptInterface(new Bridge(), "AndroidBridge");
        web.loadUrl("https://" + HOST + "/index.html");
        if (IMMERSIVE) hideSystemBars();
    }

    private static boolean isText(String p) {
        return p.endsWith(".html") || p.endsWith(".svg") || p.endsWith(".js") || p.endsWith(".css") || p.endsWith(".json") || p.endsWith(".webmanifest");
    }

    private static String mime(String p) {
        if (p.endsWith(".html")) return "text/html";
        if (p.endsWith(".svg")) return "image/svg+xml";
        if (p.endsWith(".js")) return "text/javascript";
        if (p.endsWith(".css")) return "text/css";
        if (p.endsWith(".json")) return "application/json";
        if (p.endsWith(".webmanifest")) return "application/manifest+json";
        if (p.endsWith(".png")) return "image/png";
        if (p.endsWith(".jpg") || p.endsWith(".jpeg")) return "image/jpeg";
        if (p.endsWith(".webp")) return "image/webp";
        if (p.endsWith(".woff2")) return "font/woff2";
        if (p.endsWith(".mp3")) return "audio/mpeg";
        if (p.endsWith(".ogg")) return "audio/ogg";
        if (p.endsWith(".wav")) return "audio/wav";
        return "application/octet-stream";
    }

    @SuppressWarnings("deprecation")
    private void hideSystemBars() {
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController c = getWindow().getInsetsController();
            if (c != null) {
                c.hide(WindowInsets.Type.systemBars());
                c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            }
        } else {
            getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY | View.SYSTEM_UI_FLAG_FULLSCREEN
                | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN);
        }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus && IMMERSIVE) hideSystemBars();
    }

    private void toast(final String text) {
        runOnUiThread(new Runnable() { @Override public void run() { Toast.makeText(MainActivity.this, text, Toast.LENGTH_SHORT).show(); } });
    }

    private static String safeName(String name) {
        String n = name == null ? "" : name.replaceAll("[^A-Za-z0-9._-]", "");
        return n.endsWith(".png") ? n : "malen.png";
    }

    /** Android 10+: MediaStore, no permission. Android 8/9: public Pictures dir, needs WRITE_EXTERNAL_STORAGE. */
    private void savePicture(byte[] png, String name) throws IOException {
        if (Build.VERSION.SDK_INT >= 29) {
            ContentValues v = new ContentValues();
            v.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
            v.put(MediaStore.MediaColumns.MIME_TYPE, "image/png");
            v.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/Malen");
            v.put(MediaStore.MediaColumns.IS_PENDING, 1);
            Uri uri = getContentResolver().insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, v);
            if (uri == null) throw new IOException("MediaStore insert failed");
            try (OutputStream out = getContentResolver().openOutputStream(uri)) { out.write(png); }
            v.clear();
            v.put(MediaStore.MediaColumns.IS_PENDING, 0);
            getContentResolver().update(uri, v, null, null);
        } else {
            @SuppressWarnings("deprecation")
            File dir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_PICTURES), "Malen");
            if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("mkdir failed");
            File f = new File(dir, name);
            try (OutputStream out = new FileOutputStream(f)) { out.write(png); }
            MediaScannerConnection.scanFile(this, new String[] { f.getPath() }, new String[] { "image/png" }, null);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        final byte[] png = pendingPng; final String name = pendingName;
        pendingPng = null; pendingName = null;
        if (png == null) return;
        if (results.length == 0 || results[0] != PackageManager.PERMISSION_GRANTED) { toast("Speichern nicht erlaubt"); return; }
        new Thread(new Runnable() { @Override public void run() {
            try { savePicture(png, name); toast("Bild gespeichert"); } catch (Exception e) { toast("Speichern fehlgeschlagen"); }
        } }).start();
    }

    /**
     * Serves shared pictures from cacheDir/share to the app chosen in the share sheet (androidx FileProvider isn't
     * available in this Gradle-free build). Read-only, not exported; access comes only from the per-intent URI grant.
     */
    public static class ShareProvider extends ContentProvider {
        static final String AUTHORITY = "com.github.lordvlad.draw.share";

        static File dir(Context c) { return new File(c.getCacheDir(), "share"); }

        private File file(Uri uri) throws FileNotFoundException {
            File f = new File(dir(getContext()), safeName(uri.getLastPathSegment()));
            if (!f.isFile()) throw new FileNotFoundException(uri.toString());
            return f;
        }

        @Override public boolean onCreate() { return true; }
        @Override public String getType(Uri uri) { return "image/png"; }

        @Override
        public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
            return ParcelFileDescriptor.open(file(uri), ParcelFileDescriptor.MODE_READ_ONLY);
        }

        @Override
        public Cursor query(Uri uri, String[] projection, String selection, String[] args, String sort) {
            String[] cols = projection != null ? projection : new String[] { OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE };
            MatrixCursor c = new MatrixCursor(cols);
            File f;
            try { f = file(uri); } catch (FileNotFoundException e) { return c; }
            Object[] row = new Object[cols.length];
            for (int i = 0; i < cols.length; i++) {
                if (OpenableColumns.DISPLAY_NAME.equals(cols[i])) row[i] = f.getName();
                else if (OpenableColumns.SIZE.equals(cols[i])) row[i] = f.length();
            }
            c.addRow(row);
            return c;
        }

        @Override public Uri insert(Uri uri, ContentValues values) { throw new UnsupportedOperationException(); }
        @Override public int delete(Uri uri, String sel, String[] args) { throw new UnsupportedOperationException(); }
        @Override public int update(Uri uri, ContentValues v, String sel, String[] args) { throw new UnsupportedOperationException(); }
    }

    private class Bridge {
        /** Saves the finished picture to the gallery. Returns false if it is waiting for permission or failed. */
        @JavascriptInterface
        public boolean saveImage(String base64, String name) {
            byte[] png = Base64.decode(base64, Base64.DEFAULT);
            String n = safeName(name);
            if (Build.VERSION.SDK_INT < 29 && checkSelfPermission(android.Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
                pendingPng = png; pendingName = n;
                runOnUiThread(new Runnable() { @Override public void run() {
                    requestPermissions(new String[] { android.Manifest.permission.WRITE_EXTERNAL_STORAGE }, 1);
                } });
                return false;
            }
            try { savePicture(png, n); toast("Bild gespeichert"); return true; }
            catch (Exception e) { toast("Speichern fehlgeschlagen"); return false; }
        }

        /** Opens the system share sheet with the picture. */
        @JavascriptInterface
        public void shareImage(String base64, String name) {
            try {
                File dir = ShareProvider.dir(MainActivity.this);
                File[] old = dir.listFiles();
                if (old != null) for (File f : old) f.delete();  // keep only the latest shared picture
                if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("mkdir failed");
                String n = safeName(name);
                try (OutputStream out = new FileOutputStream(new File(dir, n))) { out.write(Base64.decode(base64, Base64.DEFAULT)); }
                final Uri uri = Uri.parse("content://" + ShareProvider.AUTHORITY + "/" + n);
                final Intent send = new Intent(Intent.ACTION_SEND)
                    .setType("image/png")
                    .putExtra(Intent.EXTRA_STREAM, uri)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                send.setClipData(ClipData.newRawUri(null, uri));  // lets the chooser pass the read grant on
                runOnUiThread(new Runnable() { @Override public void run() {
                    try { startActivity(Intent.createChooser(send, null)); } catch (Exception e) { toast("Teilen nicht möglich"); }
                } });
            } catch (Exception e) {
                toast("Teilen nicht möglich");
            }
        }

        @JavascriptInterface
        public boolean isApp() { return true; }

        /** The page asks to keep the screen on while it is in the foreground (e.g. a running timer). */
        @JavascriptInterface
        public void setKeepScreenOn(final boolean on) {
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    if (on) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                    else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                }
            });
        }

        @JavascriptInterface
        public void vibrate(long ms) {
            try {
                Vibrator v = (Vibrator) getSystemService(VIBRATOR_SERVICE);
                if (v == null || !v.hasVibrator()) return;
                if (Build.VERSION.SDK_INT >= 26) v.vibrate(VibrationEffect.createOneShot(ms, VibrationEffect.DEFAULT_AMPLITUDE));
                else v.vibrate(ms);
            } catch (Exception ignored) {}
        }

        /** Opens the Ko-fi donation page in the system browser; nothing else may leave the app. */
        @JavascriptInterface
        public void openUrl(final String url) {
            if (url == null || !url.equals("https://ko-fi.com/waldemarreusch")) return;
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url))); } catch (Exception ignored) {}
                }
            });
        }
    }

    @Override protected void onResume() { super.onResume(); if (web != null) web.onResume(); }
    @Override protected void onPause() { super.onPause(); if (web != null) web.onPause(); }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode != REQ_FILE) { super.onActivityResult(requestCode, resultCode, data); return; }
        if (fileCallback != null) fileCallback.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data));
        fileCallback = null;
    }

    @Override
    protected void onDestroy() {
        if (web != null) { web.destroy(); web = null; }
        super.onDestroy();
    }
}
