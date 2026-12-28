import React from 'react';
import { Image, StyleProp, StyleSheet, Text, View, ViewStyle } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { useTheme } from '../theme';

const LOGO_ON_DARK = require('../../assets/brand/tungstack-logo-dark-bg.png');
const LOGO_ON_LIGHT = require('../../assets/brand/tungstack-logo-light-bg.png');
const SPLASH = require('../../assets/brand/tungstack-splash.png');
const LOGO_RATIO = 480 / 112;

/** Colours from the Tungstack brand kit. */
const FILAMENT = '#F2A33A';
const DEEP_FORGE = '#14171C';
const GUNMETAL = '#23272F';

/**
 * "Powered by Tungstack" badge.
 * - pill:   for the dark navy sign-in screens.
 * - inline: quiet line on the page background; follows light/dark mode.
 */
export function PoweredByTungstack({
  variant = 'inline',
  style,
}: {
  variant?: 'pill' | 'inline';
  style?: StyleProp<ViewStyle>;
}) {
  const { colors, isDark } = useTheme();
  const pill = variant === 'pill';
  const height = pill ? 19 : 16;
  return (
    <View accessible accessibilityLabel="Powered by Tungstack" style={[styles.row, pill && styles.pill, style]}>
      <Text maxFontSizeMultiplier={1.2} style={{ fontSize: pill ? 12 : 11, color: pill ? '#B8BEC8' : colors.textMuted }}>
        Powered by
      </Text>
      <Image source={pill || isDark ? LOGO_ON_DARK : LOGO_ON_LIGHT} style={{ height, width: height * LOGO_RATIO }} />
    </View>
  );
}

/** Startup screen. Matches the native splash in app.json so one runs into the other. */
export function TungstackSplash() {
  return (
    <View style={styles.splash} accessible accessibilityLabel="Tungstack. Loading">
      <StatusBar style="dark" />
      <Image source={SPLASH} style={styles.splashLogo} fadeDuration={0} />
      <Text maxFontSizeMultiplier={1.2} style={styles.tagline}>
        {'Built to withstand\nthe heat'}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', alignSelf: 'center', gap: 8 },
  pill: { height: 38, paddingHorizontal: 17, borderRadius: 999, backgroundColor: GUNMETAL },
  splash: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: FILAMENT },
  splashLogo: { width: 160, height: 160 },
  tagline: {
    position: 'absolute',
    bottom: 56,
    textAlign: 'center',
    fontSize: 11,
    lineHeight: 18,
    letterSpacing: 2,
    textTransform: 'uppercase',
    color: DEEP_FORGE,
  },
});
