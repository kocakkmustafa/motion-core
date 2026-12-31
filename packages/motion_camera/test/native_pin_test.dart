import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

/// The library version stands in the build files and again in the tag that
/// every envelope carries. They must name the same version.
void main() {
  String only(String path, RegExp pattern) {
    final found = pattern.allMatches(File(path).readAsStringSync()).toList();
    expect(found, hasLength(1), reason: path);
    return found.single[1]!;
  }

  test('iOS: the envelope tag names the pinned pod', () {
    expect(
      only(
        'ios/Classes/MotionCameraPlugin.swift',
        RegExp(r'libraryTag = "mp-ios-([^"]+)"'),
      ),
      only(
        'ios/motion_camera.podspec',
        RegExp(r"s\.dependency 'MediaPipeTasksVision', '([^']+)'"),
      ),
    );
  });

  test('Android: the envelope tag names the pinned package', () {
    expect(
      only(
        'android/src/main/kotlin/com/yulalab/motion_camera/MotionCameraPlugin.kt',
        RegExp(r'LIBRARY_TAG = "mp-android-([^"]+)"'),
      ),
      only(
        'android/build.gradle.kts',
        RegExp(r'"com\.google\.mediapipe:tasks-vision:([^"]+)"'),
      ),
    );
  });
}
