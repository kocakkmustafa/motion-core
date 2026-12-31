Pod::Spec.new do |s|
  s.name             = 'motion_camera'
  s.version          = '0.2.0'
  s.summary          = 'Native camera → MediaPipe pose bridge for the Yula Motion family.'
  s.description      = <<-DESC
Streams 33-landmark pose frames from the camera into motion_core's
PoseSourceDriver contract. MediaPipeTasksVision pinned at 0.10.33 (M-L-02);
upgrades are deliberate, never automatic.
                       DESC
  s.homepage         = 'https://yulalab.com'
  s.license          = { :file => '../LICENSE' }
  s.author           = { 'Yula Lab' => 'dev@yulalab.com' }
  s.source           = { :path => '.' }
  s.source_files = 'Classes/**/*'
  s.resource_bundles = {
    'motion_camera_privacy' => ['Resources/PrivacyInfo.xcprivacy']
  }
  s.dependency 'Flutter'
  # M-L-02 pin — exact, not pessimistic (~>): a silent 0.10.x bump is a model
  # behavior change and must arrive as a deliberate family decision.
  # Not 0.10.35: its iOS library brings a network client that sends use
  # statistics; 0.10.33 has none. Read the files again before the next move.
  s.dependency 'MediaPipeTasksVision', '0.10.33'
  # The module map of 0.10.21 asked for these system libraries by itself, the one
  # of 0.10.33 does not. The pose graph needs them.
  s.frameworks = 'Metal', 'MetalKit', 'OpenGLES', 'GLKit', 'UIKit'
  s.platform = :ios, '15.0'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES', 'EXCLUDED_ARCHS[sdk=iphonesimulator*]' => 'i386' }
  s.swift_version = '5.0'
end
