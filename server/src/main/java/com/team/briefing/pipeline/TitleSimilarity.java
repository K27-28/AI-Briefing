package com.team.briefing.pipeline;

import java.text.Normalizer;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;

/**
 * Lightweight title similarity for cross-source duplicate detection: NFKC + lowercase +
 * letters/digits only, then character-bigram Jaccard similarity (with a containment rule
 * for long titles such as "Headline" vs "Headline | Site Name").
 */
public final class TitleSimilarity {

    public static final double DEFAULT_THRESHOLD = 0.6;

    private TitleSimilarity() {
    }

    /** Normalizes a title for comparison: NFKC, lowercase, letters/digits only. */
    public static String normalize(String title) {
        if (title == null || title.isEmpty()) {
            return "";
        }
        String nfkc = Normalizer.normalize(title, Normalizer.Form.NFKC).toLowerCase(Locale.ROOT);
        StringBuilder builder = new StringBuilder(nfkc.length());
        for (int i = 0; i < nfkc.length(); ) {
            int codePoint = nfkc.codePointAt(i);
            i += Character.charCount(codePoint);
            if (Character.isLetterOrDigit(codePoint)) {
                builder.appendCodePoint(codePoint);
            }
        }
        return builder.toString();
    }

    public static boolean isSimilar(String first, String second) {
        return isSimilar(first, second, DEFAULT_THRESHOLD);
    }

    public static boolean isSimilar(String first, String second, double threshold) {
        String a = normalize(first);
        String b = normalize(second);
        if (a.isEmpty() || b.isEmpty()) {
            return false;
        }
        if (a.equals(b)) {
            return true;
        }
        String shorter = a.length() <= b.length() ? a : b;
        String longer = a.length() <= b.length() ? b : a;
        int shorterCodePoints = shorter.codePointCount(0, shorter.length());
        if (shorterCodePoints >= 8 && longer.contains(shorter)) {
            return true;
        }
        Set<String> bigramsA = bigrams(a);
        Set<String> bigramsB = bigrams(b);
        if (bigramsA.isEmpty() || bigramsB.isEmpty()) {
            return false;
        }
        int intersection = 0;
        for (String bigram : bigramsA) {
            if (bigramsB.contains(bigram)) {
                intersection++;
            }
        }
        int union = bigramsA.size() + bigramsB.size() - intersection;
        return union > 0 && (double) intersection / union >= threshold;
    }

    private static Set<String> bigrams(String value) {
        int[] codePoints = value.codePoints().toArray();
        Set<String> result = new HashSet<>();
        for (int i = 0; i + 1 < codePoints.length; i++) {
            result.add(new String(codePoints, i, 2));
        }
        return result;
    }
}
