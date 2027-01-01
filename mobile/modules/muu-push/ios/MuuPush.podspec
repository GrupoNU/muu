Pod::Spec.new do |s|
  s.name           = 'MuuPush'
  s.version        = '0.1.0'
  s.summary        = "The notices of Muu's app"
  s.description    = s.summary
  s.license        = 'AGPL-3.0-or-later'
  s.author         = 'Muu contributors'
  s.homepage       = 'https://github.com/GrupoNU/muu'
  s.platforms      = { :ios => '16.7' }
  s.source         = { git: 'https://github.com/GrupoNU/muu.git' }
  s.static_framework = true

  s.dependency 'Expo'
  s.dependency 'ExpoModulesCore'
  s.dependency 'MuuDevice'
  s.dependency 'React-RCTAppDelegate'

  # service/ is the extension's, that is another program (tools/withExtensions.js).
  s.source_files = '*.swift', 'core/**/*.swift', 'app/**/*.swift'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
end
