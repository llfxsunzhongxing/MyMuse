// java -cp <Android apksig.jar> scripts/VerifyMuseApk.java <apk> <versionCode>
// The public signer fingerprint was checked against both original USB builds.
// No private key, keystore or signing credentials are needed on this machine.
import com.android.apksig.ApkVerifier;
import com.android.apksig.internal.apk.AndroidBinXmlParser;
import java.io.File;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HexFormat;
import java.util.zip.ZipFile;

class VerifyMuseApk {
    private static final String SIGNER =
        "db4c866f651536f9b4a4499090aa645089114178a99722b8979e398e1084cd42";
    private static final String ANDROID = "http://schemas.android.com/apk/res/android";

    private static void require(boolean ok, String reason) {
        if (!ok) throw new IllegalArgumentException(reason);
    }

    private static byte[] entry(ZipFile zip, String name, int limit) throws Exception {
        var row = zip.getEntry(name);
        require(row != null && row.getSize() > 0 && row.getSize() <= limit, "Invalid " + name);
        try (var in = zip.getInputStream(row)) {
            var bytes = in.readNBytes(limit + 1);
            require(bytes.length == row.getSize(), "Truncated " + name);
            return bytes;
        }
    }

    public static void main(String[] args) throws Exception {
        require(args.length == 2, "Supply the APK path and expected versionCode");
        var file = new File(args[0]);
        int expected = Integer.parseInt(args[1]);
        require(expected == 1 || expected == 2, "Unknown USB release");
        var result = new ApkVerifier.Builder(file).build().verify();
        require(result.isVerified() && (result.isVerifiedUsingV2Scheme() || result.isVerifiedUsingV3Scheme()),
            "APK signature verification failed");
        var certificates = result.getSignerCertificates();
        require(certificates.size() == 1, "Unexpected number of APK signers");
        var digest = MessageDigest.getInstance("SHA-256").digest(certificates.get(0).getEncoded());
        require(SIGNER.equals(HexFormat.of().formatHex(digest)), "APK signer changed");
        try (var zip = new ZipFile(file)) {
            var xml = new AndroidBinXmlParser(ByteBuffer.wrap(entry(zip, "AndroidManifest.xml", 4 << 20)));
            boolean packageOk = false, codeOk = false, network = false;
            while (xml.next() != AndroidBinXmlParser.EVENT_END_DOCUMENT) {
                if (xml.getEventType() != AndroidBinXmlParser.EVENT_START_ELEMENT) continue;
                for (int i = 0; i < xml.getAttributeCount(); i++) {
                    String name = xml.getAttributeName(i);
                    if ("manifest".equals(xml.getName()) && "package".equals(name))
                        packageOk = "app.mymuse.mobile".equals(xml.getAttributeStringValue(i));
                    if (!ANDROID.equals(xml.getAttributeNamespace(i))) continue;
                    if ("manifest".equals(xml.getName()) && "versionCode".equals(name))
                        codeOk = xml.getAttributeIntValue(i) == expected;
                    if (!"application".equals(xml.getName())) continue;
                    if ("networkSecurityConfig".equals(name)) network = true;
                    if ("debuggable".equals(name) || "testOnly".equals(name))
                        require(!xml.getAttributeBooleanValue(i), "Debug or test-only application");
                }
            }
            require(packageOk, "APK package mismatch");
            require(codeOk, "APK versionCode mismatch");
            require(network, "USB network config absent");
            var js = new String(entry(zip, "assets/index.android.bundle", 48 << 20), StandardCharsets.ISO_8859_1);
            require(js.contains("127.0.0.1:18787") && js.contains("91a87084-ee2d-41f3-8b1c-a6fc6660c690"),
                "USB endpoint or Expo project mismatch");
            if (expected == 2) {
                for (String marker : new String[] {"/api/personal/mobile", "/api/personal/read",
                        "mymuse.feedback.", "getLastNotificationResponseAsync"}) {
                    require(js.contains(marker), "Mobile feature missing: " + marker);
                }
            }
        }
        System.out.println("MyMuse APK verified (signature, signer, app ID, release " + expected +
            ", USB network, Expo project and client bundle)");
    }
}
